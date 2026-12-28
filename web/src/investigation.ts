import type { CaseState, Clue, TranscriptTurn } from './types';

/** The contradiction the server records when Viktor's alibi breaks. */
export const CONTRADICTION = 'viktor_timeline';

/**
 * The fact each clue turns on, as the story lines say it in English or French, in words or figures.
 * A live model may rephrase a line, but it is told to keep every fact and digit.
 */
export const CLUE_FACTS: Record<string, RegExp> = {
  logbook_gap: /twenty[- ]one fourteen|\b21\s?[:h.]?\s?14\b/i,
  manifest_weight: /\b(four|4)[- ]?ton|quatre tonnes/i,
  french_cable: /seventy[- ]four|soixante[- ]quatorze|\b74\b|beacon sector|secteur de la balise/i,
  tape4_erasure: /twenty[- ]one twenty[- ]two|vingt et une heures vingt[- ]deux|\b21\s?[:h.]?\s?22\b/i,
  viktor_alibi: /\bpier (two|2)\b|\bquai (deux|2)\b/i,
  vault_suffix: /\b(one[-, ]+nine|nineteen|1[- ]?9)\b|\bun[-, ]+neuf\b|dix[- ]neuf/i,
  blackbox_tape4: /case solved|diverted (the )?(mv )?valiant/i,
};

/**
 * Index of the wire intercept entry that revealed a clue: the first reply on the clue's extension that
 * states its fact. A line the caller heard wins over one cut off before the fact. -1 when none in view does.
 */
export function clueTurnIndex(clue: Pick<Clue, 'id' | 'extension'>, turns: readonly TranscriptTurn[]): number {
  const fact = CLUE_FACTS[clue.id];
  if (!fact) return -1;
  const firstStating = (text: (turn: TranscriptTurn) => string) => turns.findIndex(
    (turn) => turn.role === 'assistant' && turn.extension === clue.extension && fact.test(text(turn)),
  );
  const heard = firstStating((turn) => turn.text);
  return heard >= 0 ? heard : firstStating((turn) => turn.text + (turn.interrupted_tail ?? ''));
}

/** What the investigator is looking at, shared by the ledger, the chart and the wire. */
export interface Investigation {
  clue: string | null;
  /** Bumps on every pick, so picking the same clue again scrolls and inks the wire once more. */
  take: number;
  conflictOpen: boolean;
}

export const NO_INVESTIGATION: Investigation = { clue: null, take: 0, conflictOpen: false };

type Findings = Pick<CaseState, 'unlockedClues' | 'contradictions'>;

export type InvestigationAction =
  | { type: 'pick'; clue: string }
  /** Land on a beat: pick its clue and set the timeline strip open or shut. */
  | { type: 'focus'; clue: string; compare: boolean }
  | { type: 'toggleConflict' }
  | { type: 'close' }
  /** The case changed: drop a selection or strip it no longer supports, such as after a reset. */
  | { type: 'sync'; state: Findings };

export function investigate(current: Investigation, action: InvestigationAction): Investigation {
  switch (action.type) {
    case 'pick':
      return { ...current, clue: action.clue, take: current.take + 1 };
    case 'focus':
      return { clue: action.clue, take: current.take + 1, conflictOpen: action.compare };
    case 'toggleConflict':
      return { ...current, conflictOpen: !current.conflictOpen };
    case 'close':
      return current.clue === null && !current.conflictOpen ? current : { ...current, clue: null, conflictOpen: false };
    case 'sync': {
      const clue = current.clue && action.state.unlockedClues.includes(current.clue) ? current.clue : null;
      const conflictOpen = current.conflictOpen && action.state.contradictions.includes(CONTRADICTION);
      return clue === current.clue && conflictOpen === current.conflictOpen
        ? current : { ...current, clue, conflictOpen };
    }
  }
}

/** The two accounts behind `viktor_timeline`. Each is shown only once its clue is on file. */
const TESTIMONY = [
  { witness: 'Moreau', clue: 'tape4_erasure', at: '21:22', account: '21:22 terminal wipe' },
  { witness: 'Viktor', clue: 'viktor_alibi', at: '21:30', account: '“Pier 2 until 21:30”' },
] as const;

export interface TimelineConflict {
  sides: { witness: string; account: string | null }[];
  /** Minutes between the wipe and the end of the alibi, once both accounts are on file. */
  overlapMinutes: number | null;
}

const minutes = (clock: string) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3));

export function timelineConflict(state: Findings): TimelineConflict | null {
  if (!state.contradictions.includes(CONTRADICTION)) return null;
  const sides = TESTIMONY.map(({ witness, clue, account }) => ({
    witness, account: state.unlockedClues.includes(clue) ? account : null,
  }));
  const [wipe, alibi] = TESTIMONY;
  return { sides, overlapMinutes: sides.every((side) => side.account) ? minutes(alibi.at) - minutes(wipe.at) : null };
}
