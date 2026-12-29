import { utcStamp } from './components/InterceptTranscript';
import { timelineConflict } from './investigation';
import { exhibitCode, safeProofs, type DigitProof, type ProofStatus } from './provenance';
import type { Extension, Snapshot } from './types';

export const DOSSIER_REFERENCE = 'HMCG/STN9/87-11/VALIANT';

export interface TimelineEntry {
  at: string;
  event: string;
  source: string;
}

export interface ProofRow {
  slot: string;
  digit: string | null;
  status: ProofStatus;
  /** Exhibit, channel and wire time of the proving line. Empty while the digit has no proof. */
  source: string;
  quote: string | null;
  note: string;
}

export interface CrossExamRecord {
  heading: string;
  broken: boolean;
  /** The two heard exhibits that broke him, such as "EX-04 · The Tape 4 erasure". Empty until then. */
  exhibits: string[];
  summary: string;
  /** The caller's words that did it, and what he admitted, as heard. */
  accusation: string | null;
  admission: string | null;
}

export interface Dossier {
  solved: boolean;
  stamp: 'DECLASSIFIED // STATION 9' | 'IN PROGRESS';
  finding: string;
  /** `times` names the two clashing timestamps once the contradiction is verified. */
  timeline: { heading: string; times: string | null; verified: boolean; entries: TimelineEntry[]; verdict: string };
  proofs: ProofRow[];
  crossExam: CrossExamRecord;
  telemetry: [label: string, value: string][];
  compiled: string;
}

/** Events the report may list, each only once the clue that states it is on file. In time order. */
const EVENTS: { clue: string; extension: Extension; at: string; event: string }[] = [
  { clue: 'logbook_gap', extension: '0', at: '21:14', event: 'Station 9 radar goes dark' },
  { clue: 'logbook_gap', extension: '0', at: '21:20', event: 'MV Valiant distress call' },
  { clue: 'tape4_erasure', extension: '1', at: '21:22',
    event: 'Tape 4 wiped from the Harbor Engineering terminal under Lind’s own key' },
  { clue: 'viktor_alibi', extension: '2', at: '21:30', event: 'Lind says he was at Pier 2 until this time' },
];

/** `mm:ss`, or `h:mm:ss` past the hour. */
export function wireTime(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const two = (value: number) => String(value).padStart(2, '0');
  const hours = Math.floor(total / 3600);
  const clock = `${two(Math.floor((total % 3600) / 60))}:${two(total % 60)}`;
  return hours ? `${hours}:${clock}` : clock;
}

function timeline(snapshot: Snapshot | null): Dossier['timeline'] {
  const unlocked = new Set(snapshot?.state.unlockedClues);
  const entries = EVENTS.filter(({ clue }) => unlocked.has(clue)).map(({ clue, extension, at, event }) => ({
    at: `${at} UTC`, event, source: `${exhibitCode(clue, snapshot?.clues ?? [])} · EXT ${extension}`,
  }));
  const conflict = snapshot ? timelineConflict(snapshot.state) : null;
  const minutes = conflict?.overlapMinutes ?? null;
  if (minutes !== null) {
    return {
      entries,
      verified: true,
      heading: `VERIFIED ${minutes}-MINUTE TIMELINE CONTRADICTION`,
      times: '21:22 UTC vs 21:30 UTC',
      verdict: `Lind claims Pier 2 until 21:30. Tape 4 was wiped at 21:22 from his department’s terminal under `
        + `his own key, ${minutes} minutes inside that alibi.`,
    };
  }
  const bothOnFile = unlocked.has('tape4_erasure') && unlocked.has('viktor_alibi');
  return {
    entries,
    verified: false,
    heading: `TIMELINE CONTRADICTION · ${conflict ? 'UNVERIFIED' : 'NOT ESTABLISHED'}`,
    times: null,
    verdict: conflict ? 'Lind has been challenged on the line, but one of the two accounts is not yet on file.'
      : bothOnFile ? 'Both accounts are on file. Neither has been put to the witness.'
      : 'No conflicting accounts on file yet.',
  };
}

function proofRow(proof: DigitProof, snapshot: Snapshot | null): ProofRow {
  const { slot, digit, status, extension, turn, quote } = proof;
  const row = { slot, digit, status };
  if (status === 'sealed') return { ...row, source: '', quote: null, note: 'SEALED. No intercept on file.' };
  if (status === 'unproven') {
    return { ...row, source: '', quote: null, note: 'UNPROVEN. Keyed at the vault with no intercept on file.' };
  }
  const name = snapshot?.characters[extension]?.name ?? proof.witness;
  const source = [`${proof.exhibit} · EXT ${extension} ${name}`, ...(turn ? [utcStamp(turn.created_at)] : [])].join(' · ');
  return { ...row, source, quote, note: '' };
}

/** Viktor's cross-examination, quoting only what was said and heard. */
function crossExamination(snapshot: Snapshot | null): CrossExamRecord {
  const exam = snapshot?.state.crossExam;
  const none = { broken: false, exhibits: [], accusation: null, admission: null };
  if (!exam?.attempts) {
    // Names nobody: a fresh case has not earned a suspect.
    const summary = 'No suspect has been cross-examined.';
    return { ...none, heading: 'CROSS-EXAMINATION · NOT ATTEMPTED', summary };
  }
  if (exam.status !== 'broken') {
    const rebutted = `${exam.attempts} ${exam.attempts === 1 ? 'accusation' : 'accusations'}`;
    return {
      ...none,
      heading: 'CROSS-EXAMINATION · NOT YET BROKEN',
      summary: exam.status === 'pending' ? 'The suspect has begun to admit it. His statement is not yet on record.'
        : `${rebutted} rebutted. The tape stays sealed.`,
    };
  }
  const said = (id: number | null) => snapshot?.transcripts.find((turn) => turn.id === id)?.text ?? null;
  const clues = snapshot?.clues ?? [];
  const admission = said(exam.admissionTurn);
  const confessed = admission?.split(/(?<=[.!?…])\s+/).filter((line) => /pier|keyed|wiped/i.test(line)).join(' ');
  return {
    heading: 'CROSS-EXAMINATION BROKEN · LIND ADMITTED',
    broken: true,
    exhibits: exam.cited.map((id) => `${exhibitCode(id, clues)} · ${clues.find((clue) => clue.id === id)?.title ?? id}`),
    summary: `Broken on two exhibits the caller had heard${exam.bargeIn ? ', put to him as a barge-in' : ''}.`,
    accusation: said(exam.accusationTurn),
    admission: confessed || admission,
  };
}

function transport(calls: number, verified: number): string {
  if (!calls) return 'No call on file';
  if (verified === calls) return 'Twilio · HMAC-SHA1 verified';
  if (!verified) return 'Browser simulator · no Twilio signature';
  return `Twilio HMAC verified on ${verified} of ${calls} calls`;
}

function telemetry(snapshot: Snapshot | null): Dossier['telemetry'] {
  const wire = snapshot?.wire;
  const calls = wire?.calls ?? 0;
  const channels = wire?.extensions ?? [];
  const keys = wire?.dtmfKeys.length ?? 0;
  const rows: Dossier['telemetry'] = [
    ['Channels patched', channels.length ? `${channels.length} of 4 · EXT ${channels.join(', ')}` : '0 of 4'],
    ['Barge-in interrupts handled', String(snapshot?.state.interruptionCount ?? 0)],
    ['DTMF digits verified', `${snapshot?.state.caseSolved ? 4 : 0}/4 safe · ${keys} ${keys === 1 ? 'key' : 'keys'} sent`],
    ['Total wire time', `${wireTime(wire?.seconds ?? 0)} over ${calls} ${calls === 1 ? 'call' : 'calls'}`],
  ];
  const lat = snapshot?.latency;
  if (lat && lat.samples > 0) {
    const p50 = lat.ttft?.p50Ms ?? lat.averageTtftMs;
    const p95 = lat.ttft?.p95Ms ?? lat.lastTtftMs;
    const parts = [`TTFT p50 ${p50 ?? '—'} / p95 ${p95 ?? '—'} ms`];
    if (lat.turn?.p50Ms !== null && lat.turn?.p50Ms !== undefined) parts.push(`Turn p50 ${lat.turn.p50Ms} ms`);
    if (lat.bargeInCutover?.lastMs !== null && lat.bargeInCutover?.lastMs !== undefined) {
      parts.push(`Cutover ${lat.bargeInCutover.lastMs < 1 && lat.bargeInCutover.lastMs > 0 ? '<1' : lat.bargeInCutover.lastMs} ms`);
    }
    rows.push(['Voice link latency', parts.join(' · ')]);
  }
  rows.push(['Transport', transport(calls, wire?.verifiedCalls ?? 0)]);
  return rows;
}

function finding(snapshot: Snapshot | null): string {
  const clues = snapshot?.clues ?? [];
  if (snapshot?.state.caseSolved) {
    // The server's own closing line, so the report never states more than the case does.
    const closing = clues.find((clue) => clue.id === 'blackbox_tape4')?.description;
    return closing?.replace(/^Case Solved!\s*/, '') ?? 'Tape 4 recovered. The case is closed.';
  }
  const onFile = clues.filter((clue) => clue.unlocked).length;
  if (!onFile && !snapshot?.wire.calls) return 'Inquiry not yet opened. No traffic on file.';
  return `Inquiry open. ${onFile} of ${clues.length} exhibits on file. The tape vault safe is still sealed.`;
}

/** The 1987 incident report for the case on screen. `now` is in milliseconds. */
export function buildDossier(snapshot: Snapshot | null, now: number): Dossier {
  const solved = snapshot?.state.caseSolved === true;
  return {
    solved,
    stamp: solved ? 'DECLASSIFIED // STATION 9' : 'IN PROGRESS',
    finding: finding(snapshot),
    timeline: timeline(snapshot),
    proofs: safeProofs(snapshot).map((proof) => proofRow(proof, snapshot)),
    crossExam: crossExamination(snapshot),
    telemetry: telemetry(snapshot),
    compiled: `Compiled ${utcStamp(now / 1000)} from the Station 9 wire log.`,
  };
}

/** Plain-text copy of the report, for pasting into notes or a chat. */
export function dossierText(dossier: Dossier): string {
  return [
    'ROYAL NAVY · HM COASTGUARD',
    'INCIDENT REPORT · STATION 9 NORTH SEA WATCH · NOVEMBER 1987',
    `FILE ${DOSSIER_REFERENCE}`,
    `STATUS: ${dossier.stamp}`,
    'SUBJECT: Disappearance of MV Valiant',
    '',
    dossier.finding,
    '',
    `1. ${dossier.timeline.heading}${dossier.timeline.times ? ` (${dossier.timeline.times})` : ''}`,
    ...dossier.timeline.entries.map((entry) => `   ${entry.at}  ${entry.event}  [${entry.source}]`),
    `   ${dossier.timeline.verdict}`,
    '',
    '2. TAPE VAULT SAFE · DIGIT PROOFS',
    ...dossier.proofs.flatMap((proof) => [
      `   ${proof.slot} = ${proof.digit ?? '?'}  ${proof.source}`.trimEnd(),
      ...(proof.quote ? [`        "${proof.quote}"`] : []),
      ...(proof.note ? [`        ${proof.note}`] : []),
    ]),
    '',
    `3. ${dossier.crossExam.heading}`,
    ...dossier.crossExam.exhibits.map((exhibit) => `   ${exhibit}`),
    `   ${dossier.crossExam.summary}`,
    ...(dossier.crossExam.accusation ? [`   Accusation: "${dossier.crossExam.accusation}"`] : []),
    ...(dossier.crossExam.admission ? [`   Admission: "${dossier.crossExam.admission}"`] : []),
    '',
    '4. CONVERSATIONRELAY TELEMETRY',
    ...dossier.telemetry.map(([label, value]) => `   ${label}: ${value}`),
    '',
    dossier.compiled,
  ].join('\n');
}
