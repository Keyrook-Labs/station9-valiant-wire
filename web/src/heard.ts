/** The case as the caller has heard it, while a line is still being voiced in this browser. */
import type { Clearance, Snapshot, TranscriptTurn } from './types';

export interface Voicing {
  /** The reply, as received so far. */
  text: string;
  /** Characters of it heard. */
  heard: number;
  /** The newest transcript line there was when the reply began; its own saved line comes after. */
  after: number;
}

/** The demand of the vault that each clue meets. */
const DEMANDS: Record<string, keyof Clearance> = {
  logbook_gap: 'operatorLog', french_cable: 'cableCode', vault_suffix: 'reelNumber',
};

/** The id of the newest line on the transcript, or 0 when there is none. */
export function newestLine(snapshot: Snapshot | null): number {
  return snapshot?.transcripts.at(-1)?.id ?? 0;
}

/** The saved transcript line being voiced, if it has been saved yet. A cut line already holds only what was heard. */
function voicedLine(turns: readonly TranscriptTurn[], voicing: Voicing): number {
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index];
    if (turn.role === 'assistant') {
      return turn.id > voicing.after && !turn.cut && turn.text.startsWith(voicing.text) ? index : -1;
    }
  }
  return -1;
}

/**
 * While a line is being voiced its unspoken words are not on the page, and nothing that only those words
 * establish is shown yet: the clue, its digits, the confession or the verdict.
 */
export function asHeard(snapshot: Snapshot | null, voicing: Voicing | null): Snapshot | null {
  if (!snapshot || !voicing) return snapshot;
  const index = voicedLine(snapshot.transcripts, voicing);
  if (index < 0 || voicing.heard >= snapshot.transcripts[index].text.length) return snapshot;
  const line = snapshot.transcripts[index];
  const pending = new Set(Object.entries(line.establishes ?? {})
    .filter(([, at]) => at > voicing.heard).map(([clue]) => clue));
  const printed: TranscriptTurn = { ...line, text: line.text.slice(0, voicing.heard), printing: true };
  const transcripts = snapshot.transcripts.map((turn, at) => (at === index ? printed : turn));
  if (!pending.size) return { ...snapshot, transcripts };
  const { state, clearance } = snapshot;
  const confessing = pending.has('vault_suffix') && state.crossExam.status === 'broken';
  return {
    ...snapshot,
    transcripts,
    state: {
      ...state,
      unlockedClues: state.unlockedClues.filter((clue) => !pending.has(clue)),
      caseSolved: state.caseSolved && !pending.has('blackbox_tape4'),
      crossExam: confessing ? { ...state.crossExam, status: 'pending' } : state.crossExam,
    },
    clues: snapshot.clues.map((clue) => (
      pending.has(clue.id) ? { ...clue, unlocked: false, status: 'locked', description: null } : clue)),
    clearance: clearance && {
      ...clearance,
      ...Object.fromEntries([...pending].filter((clue) => clue in DEMANDS).map((clue) => [DEMANDS[clue], false])),
      crossExam: clearance.crossExam && !confessing,
    },
  };
}
