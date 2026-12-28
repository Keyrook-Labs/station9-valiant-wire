import { CLUE_FACTS, clueTurnIndex } from './investigation';
import type { Clue, Extension, Snapshot, TranscriptTurn } from './types';

/**
 * Where each digit of the tape vault code comes from. The server owns the code (`PIN` in server/story.py);
 * tests/test_switchboard.py reads this table and checks it against the story.
 */
export const SAFE_DIGITS = [
  { slot: 'D1', digit: '7', clue: 'french_cable', extension: '1', witness: 'Moreau' },
  { slot: 'D2', digit: '4', clue: 'french_cable', extension: '1', witness: 'Moreau' },
  { slot: 'D3', digit: '1', clue: 'vault_suffix', extension: '2', witness: 'Viktor' },
  { slot: 'D4', digit: '9', clue: 'vault_suffix', extension: '2', witness: 'Viktor' },
] as const;

/** The words or figures that state each digit pair, in English or French. */
export const DIGIT_STATEMENTS: Record<string, RegExp> = {
  french_cable: /seventy[- ]four|soixante[- ]quatorze|\bseven[-, ]+four\b|\b7[- ]?4\b/i,
  vault_suffix: CLUE_FACTS.vault_suffix,
};

/**
 * `proven` once the clue is on file and the wire carries a line stating its digits, so a lit cell always
 * has an intercept to show. `sealed` until then, and `unproven` when the safe was opened without that.
 */
export type ProofStatus = 'sealed' | 'proven' | 'unproven';

export interface DigitProof {
  slot: string;
  /** Null while sealed, so no view can show a digit the caller has not earned. */
  digit: string | null;
  status: ProofStatus;
  clue: string;
  extension: Extension;
  witness: string;
  /** Badge matching the ledger number, such as EX-03. */
  exhibit: string;
  /** The intercept line that states the digits. Set on every proven digit and no other. */
  turn: TranscriptTurn | null;
  quote: string | null;
  /** False when the caller cut in before the digits were spoken. */
  heard: boolean;
}

/** A clue's exhibit badge. Exhibits carry the clue's ledger number. */
export function exhibitCode(id: string, clues: readonly Pick<Clue, 'id'>[]): string {
  const index = clues.findIndex((clue) => clue.id === id);
  return index < 0 ? '' : `EX-${String(index + 1).padStart(2, '0')}`;
}

/** The sentence of `text` that matches, so a dossier quotes the statement and not the whole reply. */
function sentence(text: string, pattern: RegExp): string | null {
  return text.split(/(?<=[.!?…])\s+/).find((part) => pattern.test(part))?.trim() ?? null;
}

/** The first line on an extension that states a fact. A line the caller heard wins over a cut tail. */
function statingLine(turns: readonly TranscriptTurn[], extension: Extension, pattern: RegExp) {
  const mine = turns.filter((turn) => turn.role === 'assistant' && turn.extension === extension);
  const full = (turn: TranscriptTurn) => turn.text + (turn.interrupted_tail ?? '');
  const heard = mine.find((turn) => pattern.test(turn.text));
  const turn = heard ?? mine.find((item) => pattern.test(full(item)));
  if (!turn) return { turn: null, quote: null, heard: false };
  return { turn, quote: sentence(heard ? turn.text : full(turn), pattern), heard: Boolean(heard) };
}

/** The four lock proofs, D1 to D4, for the case on screen. */
export function safeProofs(snapshot: Snapshot | null): DigitProof[] {
  return SAFE_DIGITS.map(({ slot, digit, clue, extension, witness }) => {
    const line = snapshot?.state.unlockedClues.includes(clue)
      ? statingLine(snapshot.transcripts, extension, DIGIT_STATEMENTS[clue])
      : { turn: null, quote: null, heard: false };
    const status: ProofStatus = line.turn ? 'proven' : snapshot?.state.caseSolved ? 'unproven' : 'sealed';
    return {
      slot, status, clue, extension, witness, ...line,
      digit: status === 'sealed' ? null : digit,
      exhibit: exhibitCode(clue, snapshot?.clues ?? []),
    };
  });
}

/** The line a picked clue inks: the one its lit lock proof quotes, else the first that states the clue. */
export function recallTurn(clue: Pick<Clue, 'id' | 'extension'>, snapshot: Snapshot): TranscriptTurn | null {
  const proof = safeProofs(snapshot).find((item) => item.clue === clue.id && item.turn);
  return proof?.turn ?? snapshot.transcripts[clueTurnIndex(clue, snapshot.transcripts)] ?? null;
}
