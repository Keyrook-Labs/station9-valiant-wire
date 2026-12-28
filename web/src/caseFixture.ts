/** Test data: the wire and snapshot the mock provider produces for the guided replay. Not imported by the app. */
import type { Extension, Snapshot, TranscriptTurn, WireStats } from './types';

/** Ledger order, extension and description of each clue, as the server sends them. */
export const LEDGER: [id: string, extension: Extension, description: string][] = [
  ['logbook_gap', '0', 'Radar blacked out at 21:14, six minutes before the distress call.'],
  ['manifest_weight', '0', 'An unlisted four-ton crate boarded MV Valiant at Bergen.'],
  ['french_cable', '1', 'A French coastguard cable mentioned code 74 and a diversion to Beacon Sector.'],
  ['tape4_erasure', '1', 'Tape 4 was wiped from the Harbor Engineering terminal at 21:22.'],
  ['viktor_alibi', '2', 'Viktor claims he was at Pier 2 until 21:30.'],
  ['vault_suffix', '2', 'Viktor let slip that the backup reel digits are 19.'],
  ['blackbox_tape4', '3', 'Case Solved! Harbor Chief Viktor Lind deliberately diverted MV Valiant to smuggling coordinates while wiping Tape 4 at 21:22.'],
];
export const ALL_CLUES = LEDGER.map(([id]) => id);

export function wireTurn(id: number, extension: Extension, text: string,
  extra: Partial<TranscriptTurn> = {}): TranscriptTurn {
  return {
    id, caller_hash: 'h', call_sid: 'SIM-1', turn_index: id, role: 'assistant', extension, text,
    interrupted_tail: null, language: 'en-US', latency_ms: null, created_at: 76_440 + id, ...extra,
  };
}

export const CABLE_FR = "Voici le câble des garde-côtes. Code soixante-quatorze. Déroutez le Valiant vers le secteur de la balise. C'est la dernière transmission que j'ai.";
export const ALIBI = wireTurn(4, '2', 'Harbor Engineering, Lind speaking. Make it quick. I was at Pier Two', {
  interrupted_tail: ' until twenty-one thirty, checking the winch relays, and anybody on the night shift can tell you that.',
});
export const CONFRONTED = wireTurn(5, '2', "You cut me off. Let me finish. I said I was at the pier. That doesn't mean I touched the terminal. The backup reel ends in one nine. That's all I know.");

/** One line per clue source, in the order the guided replay hears them. */
export const REPLAY_WIRE: TranscriptTurn[] = [
  wireTurn(1, '0', 'The radar went dark at twenty-one fourteen. The weigh sheet shows an unlisted four-ton crate went aboard at Bergen.'),
  wireTurn(2, '1', CABLE_FR, { language: 'fr-FR' }),
  wireTurn(3, '1', 'La bande quatre a été effacée à vingt et une heures vingt-deux, depuis le terminal du service technique du port.', { language: 'fr-FR' }),
  ALIBI,
  CONFRONTED,
  wireTurn(6, '3', 'Case Solved! Harbor Chief Viktor Lind deliberately diverted MV Valiant to smuggling coordinates while wiping Tape 4 at 21:22.'),
];

const NO_WIRE: WireStats = { calls: 0, verifiedCalls: 0, seconds: 0, dtmfKeys: '', extensions: [] };

export function caseSnapshot(unlocked: string[], options: {
  turns?: TranscriptTurn[];
  contradictions?: string[];
  caseSolved?: boolean;
  interruptions?: number;
  wire?: Partial<WireStats>;
} = {}): Snapshot {
  const names = ['Maren Solberg', 'Dr. Henri Moreau', 'Viktor Lind', 'Automated Tape Vault'];
  return {
    sessionId: 'h', title: 'Station 9: Valiant Wire', active: false, wire: { ...NO_WIRE, ...options.wire },
    state: {
      trust: 50, suspicion: 0, activeExtension: '0', currentLanguage: 'en-US', vaultBuffer: '',
      unlockedClues: unlocked, contradictions: options.contradictions ?? [],
      caseSolved: options.caseSolved ?? unlocked.includes('blackbox_tape4'),
      callCount: 1, previousCallSummary: '', interruptionCount: options.interruptions ?? 0,
    },
    characters: Object.fromEntries(names.map((name, index) => [String(index), { name }])) as Snapshot['characters'],
    clues: LEDGER.map(([id, extension, description]) => ({
      id, extension, title: id, status: unlocked.includes(id) ? 'unlocked' : 'locked', unlocked: unlocked.includes(id),
      description: unlocked.includes(id) ? description : null,
    })),
    transcripts: options.turns ?? REPLAY_WIRE,
    protocolEvents: [],
    latency: { samples: 0, lastTtftMs: null, averageTtftMs: null },
  };
}
