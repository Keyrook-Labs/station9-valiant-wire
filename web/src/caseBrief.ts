/**
 * The 1987 Admiralty Investigation Brief as Markdown. It states what the A4 dossier states and no more,
 * with phone numbers and credentials masked and every quoted value made inert.
 */
import { downloadFile } from './auditExport';
import { utcStamp } from './components/InterceptTranscript';
import { DOSSIER_REFERENCE, buildDossier, type Dossier, type ProofRow } from './dossier';
import { DIGIT_STATEMENTS, exhibitCode, safeProofs } from './provenance';
import type { Language, Snapshot } from './types';

export const BRIEF_TYPE = 'text/markdown;charset=utf-8';

/** The coastguard cable as the story files it, shown beside whichever language was heard. */
export const CABLE_ON_FILE: Record<Language, string> = {
  'fr-FR': 'Code soixante-quatorze. Déroutez le Valiant vers le secteur de la balise.',
  'en-US': 'Code seventy-four. Divert the Valiant to Beacon Sector.',
};

// The same shapes server/audit.py masks. The browser holds no secrets, so it matches on shape alone.
const URL_LOGIN = /(?<=:\/\/)[^/\s:@]+:[^/\s@]+(?=@)/g;
const AUTHORIZATION = /\b(bearer|basic)\s+(?=[\w.~+/=-]*\d)[\w.~+/=-]{12,}/gi;
const KEYS = new RegExp([
  String.raw`\bsk-[\w-]{16,}`,                             // OpenAI and Anthropic keys
  String.raw`\bAIza[\w-]{30,}`,                            // Google keys
  String.raw`\beyJ[\w-]+\.[\w-]+\.[\w-]+`,                 // JWTs, such as a Voice SDK token
  String.raw`(?<![A-Za-z0-9])[A-Za-z0-9]{32,}(?![A-Za-z0-9])`, // Twilio SIDs, auth tokens, key secrets, hashes
].join('|'), 'g');
const DIGIT_WORD = '(?:zero|oh|one|two|three|four|five|six|seven|eight|nine'
  + '|zéro|un|deux|trois|quatre|cinq|sept|huit|neuf)';
const PHONES = new RegExp(
  String.raw`(?<![\w+])(?:\+|\(\s?)?\p{Nd}(?:[\s().-]{0,2}\p{Nd}){6,14}(?!\p{Nd})`
  + String.raw`|\b${DIGIT_WORD}(?:[\s,.-]+${DIGIT_WORD}){6,}\b`, 'giu');
// Zero-width, soft-hyphen, direction-override and non-space control characters.
const INVISIBLE = /[\p{Cf}\u0000-\u0008\u000e-\u001f\u007f-\u009f\u034f]/gu;

/** Masks anything shaped like a Twilio or LLM credential, and phone numbers. */
export function scrub(text: string): string {
  return text
    .replace(URL_LOGIN, '[redacted]')
    .replace(AUTHORIZATION, '$1 [redacted]')
    .replace(KEYS, '[redacted]')
    .replace(PHONES, '[phone]');
}

/**
 * One inline Markdown value: redacted, held to a single line so it cannot open a block, with no live
 * HTML, emphasis, link, table cell or autolink left in it.
 */
export function md(value: string): string {
  // Flatten before scrubbing: a hidden character inside a number or token would slip it past the patterns.
  const flat = value.normalize('NFKC').replace(INVISIBLE, '').replace(/\s+/g, ' ').trim();
  return scrub(flat)
    .replace(/[\\`*_[\]~|$]/g, '\\$&')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    // A value that starts like a heading, list or rule stays text.
    .replace(/^(\d{1,9})([.)])/, '$1\\$2')
    .replace(/^[#+=-]/, '\\$&')
    // A zero-width entity keeps bare addresses from turning into links.
    .replace(/:\/\//g, ':&#8203;//')
    .replace(/\bwww\./gi, '$&&#8203;')
    .replace(/@/g, '&#8203;@');
}

/** `case-1a2b3c4d5e6f`, the same reference the wire log export carries. It cannot open the case. */
export async function caseRef(sessionId: string, subtle: SubtleCrypto | null = globalThis.crypto?.subtle ?? null) {
  // Pages served over plain HTTP from another host have no SubtleCrypto.
  if (!subtle) return 'case-unfiled';
  const digest = await subtle.digest('SHA-256', new TextEncoder().encode(`station9.audit\0${sessionId}`));
  return `case-${Array.from(new Uint8Array(digest, 0, 6), (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

/** A case reference is an identifier, so it is not run through the phone filter: its digits are not a number. */
const plainRef = (ref: string) => ref.replace(/[^A-Za-z0-9-]/g, '');

export function caseBriefFileName(ref: string): string {
  return `station9-brief-${plainRef(ref)}.md`;
}

/** Exhibits on file, in ledger order. A digit that is still sealed is struck from its clue's text. */
function exhibits(snapshot: Snapshot): string[] {
  const sealed = new Set(safeProofs(snapshot).filter((proof) => proof.status === 'sealed').map((proof) => proof.clue));
  const onFile = snapshot.clues.filter((clue) => clue.unlocked);
  return [
    `## 1. Exhibits on file (${onFile.length} of ${snapshot.clues.length})`,
    '',
    ...(onFile.length ? onFile.map((clue) => {
      const statement = sealed.has(clue.id) ? DIGIT_STATEMENTS[clue.id] : null;
      const text = clue.description ?? '';
      const shown = statement ? text.replace(new RegExp(statement.source, 'gi'), '(sealed)') : text;
      return `- **${exhibitCode(clue.id, snapshot.clues)}** · EXT ${clue.extension} · ${md(clue.title)}. ${md(shown)}`;
    }) : ['No exhibits on file.']),
  ];
}

function proofLine(proof: ProofRow): string {
  const sealed = proof.status === 'sealed' || !proof.digit;
  // The dossier's sealed note opens with SEALED, which the value column already says.
  const note = sealed ? 'No intercept on file.' : proof.note;
  const evidence = [proof.source && md(proof.source), proof.quote && `“${md(proof.quote)}”`, note && md(note)]
    .filter(Boolean).join(' · ');
  return `| ${proof.slot} | ${sealed ? 'SEALED' : proof.digit} | ${evidence} |`;
}

/** The cable in both languages, only once D1 and D2 have an intercept to stand on. */
function cable(snapshot: Snapshot): string[] {
  const heading = '## 3. Moreau cable intercept (EN↔FR)';
  if (safeProofs(snapshot)[0].status !== 'proven') return [heading, '', 'Not yet on file.'];
  const states = DIGIT_STATEMENTS.french_cable;
  const side = (language: Language, label: string) => {
    // As in the lock proofs, only words the caller heard are quoted.
    const turn = snapshot.transcripts.find(
      (line) => line.role === 'assistant' && line.extension === '1' && line.language === language
        && states.test(line.text),
    );
    if (!turn) {
      return [`**${label}** · station translation, not heard on this line`, '', `> ${md(CABLE_ON_FILE[language])}`];
    }
    const quote = turn.text.split(/(?<=[.!?…])\s+/)
      .filter((sentence) => states.test(sentence) || /beacon|balise/i.test(sentence)).join(' ');
    return [`**${label}** · heard on the wire · EXT 1 · ${utcStamp(turn.created_at)}`, '', `> ${md(quote)}`];
  };
  return [heading, '', ...side('fr-FR', 'FR'), '', ...side('en-US', 'EN')];
}

function crossExamination({ crossExam }: Dossier): string[] {
  return [
    `## 5. ${md(crossExam.heading)}`,
    '',
    ...crossExam.exhibits.map((exhibit) => `- ${md(exhibit)}`),
    ...(crossExam.exhibits.length ? [''] : []),
    md(crossExam.summary),
    ...(crossExam.accusation ? ['', `**The accusation** · “${md(crossExam.accusation)}”`] : []),
    ...(crossExam.admission ? ['', `**His admission** · “${md(crossExam.admission)}”`] : []),
  ];
}

function contradiction({ timeline }: Dossier): string[] {
  return [
    `## 4. ${md(timeline.heading)}${timeline.times ? ` (${md(timeline.times)})` : ''}`,
    '',
    ...timeline.entries.map((entry) => `- **${md(entry.at)}** ${md(entry.event)} · ${md(entry.source)}`),
    ...(timeline.entries.length ? [''] : []),
    md(timeline.verdict),
  ];
}

/** `now` is in milliseconds. `ref` comes from `caseRef`, never the session id itself. */
export function buildCaseBrief(snapshot: Snapshot, now: number, ref: string): string {
  const dossier = buildDossier(snapshot, now);
  return [
    '# Admiralty Investigation Brief',
    '',
    '**Royal Navy · HM Coastguard** · Station 9 North Sea Watch · November 1987',
    '',
    `- **File:** ${DOSSIER_REFERENCE}`,
    `- **Case:** ${plainRef(ref)}`,
    `- **Status:** ${dossier.stamp}`,
    '- **Subject:** Disappearance of MV Valiant',
    '',
    `> ${md(dossier.finding)}`,
    '',
    ...exhibits(snapshot),
    '',
    '## 2. Tape vault lock digits',
    '',
    '| Digit | Value | Proof |',
    '| --- | --- | --- |',
    ...dossier.proofs.map(proofLine),
    '',
    ...cable(snapshot),
    '',
    ...contradiction(dossier),
    '',
    ...crossExamination(dossier),
    '',
    '## 6. ConversationRelay wire summary',
    '',
    ...dossier.telemetry.map(([label, value]) => `- **${md(label)}:** ${md(value)}`),
    '',
    '---',
    '',
    `${md(dossier.compiled)} It states only what the case has on file. Phone numbers and credentials are masked.`,
    '',
  ].join('\n');
}

/** Builds the brief for the case on screen and downloads it. Resolves to the file name. */
export async function exportCaseBrief(snapshot: Snapshot, { now = Date.now, save = downloadFile } = {}) {
  const ref = snapshot.caseRef ?? await caseRef(snapshot.sessionId);
  const name = caseBriefFileName(ref);
  save(name, buildCaseBrief(snapshot, now(), ref), BRIEF_TYPE);
  return name;
}
