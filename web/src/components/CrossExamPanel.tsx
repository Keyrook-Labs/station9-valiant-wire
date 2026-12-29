import { useState } from 'react';
import { exhibitCode } from '../provenance';
import type { Clue, CrossExam, Snapshot } from '../types';

/**
 * The words the console puts in the caller's mouth for each exhibit they cite, alibi first so two read as one
 * challenge. A phone caller says it any way they like; the server reads the citations from what was said.
 */
export const CITING: [clue: string, words: string][] = [
  ['viktor_alibi', 'you said you were on Pier Two until twenty-one thirty'],
  ['tape4_erasure', 'Tape Four was wiped from your terminal at twenty-one twenty-two'],
  ['logbook_gap', 'the radar went dark at twenty-one fourteen'],
  ['manifest_weight', 'an unlisted crate went aboard at Bergen'],
  ['french_cable', 'a coastguard cable sent the Valiant to Beacon Sector'],
];

/** The accusation for the picked exhibits. With none it is only an insult, which Viktor will say. */
export function composeAccusation(picked: readonly string[]): string {
  const claims = CITING.filter(([clue]) => picked.includes(clue)).map(([, words]) => words);
  return claims.length ? `You're lying, Lind: ${claims.join(', but ')}.` : "You're lying, Lind. It was you.";
}

export const EXAM_HEADLINES: Record<CrossExam['status'], string> = {
  sealed: 'Tape sealed · Cite 2 heard exhibits',
  rebuttal: 'Rebuttal · Cite 2 heard exhibits',
  pending: 'Confession unfinished · Hear him out, or ask again',
  broken: 'CROSS-EXAMINATION BROKEN · Viktor Admitted — Tape Released',
};

/** Heard exhibits a caller can throw at Viktor, in ledger order. His own reel digits are not evidence yet. */
export function citable(snapshot: Snapshot): Clue[] {
  const names = new Set(CITING.map(([clue]) => clue));
  return snapshot.clues.filter((clue) => clue.unlocked && names.has(clue.id));
}

/** The panel appears once Viktor is on the line or has been accused. */
export function examInPlay(snapshot: Snapshot | null): boolean {
  if (!snapshot) return false;
  return snapshot.state.activeExtension === '2' || snapshot.state.crossExam.status !== 'sealed';
}

export function CrossExamPanel({ snapshot, canAccuse, speaking, onAccuse }: {
  snapshot: Snapshot | null;
  /** This browser is on a call with Viktor, so it can put an accusation to him. */
  canAccuse: boolean;
  /** Someone is talking, so an accusation now cuts in. */
  speaking: boolean;
  onAccuse: (words: string) => void;
}) {
  const [picked, setPicked] = useState<string[]>([]);
  if (!snapshot || !examInPlay(snapshot)) return null;
  const { status, attempts, cited } = snapshot.state.crossExam;
  const exhibits = citable(snapshot);
  const chosen = picked.filter((id) => exhibits.some((clue) => clue.id === id));
  const toggle = (id: string) => setPicked((current) => (
    current.includes(id) ? current.filter((item) => item !== id) : [...current, id]));

  return (
    <section className={`crossexam ${status}`} aria-label="Cross-examination of Viktor Lind">
      <div className="crossexam-head">
        <span className="engraved">CROSS-EXAM</span>
        <i className="crossexam-lamp" aria-hidden="true" />
        <strong role="status">{EXAM_HEADLINES[status]}</strong>
        {attempts > 0 && <span className="mono">{attempts} {attempts === 1 ? 'attempt' : 'attempts'}</span>}
        {canAccuse && status !== 'broken' && (
          <button type="button" className="accuse" title={composeAccusation(chosen)}
            onClick={() => onAccuse(composeAccusation(chosen))}>
            {speaking ? 'Cut In & Accuse' : 'Accuse'}
          </button>
        )}
      </div>
      <div className="crossexam-board">
        {status === 'broken' ? (
          <p className="crossexam-record mono">
            Broken on {cited.map((id) => exhibitCode(id, snapshot.clues)).join(' + ')} · filed in the Case Dossier
          </p>
        ) : (
          <>
            {exhibits.length === 0 && <span className="crossexam-none">No heard exhibits yet. Gather them first.</span>}
            {exhibits.map((clue) => (
              <button key={clue.id} type="button" className="exhibit-chip" data-exhibit={clue.id}
                aria-pressed={chosen.includes(clue.id)} disabled={!canAccuse} onClick={() => toggle(clue.id)}>
                <b>{exhibitCode(clue.id, snapshot.clues)}</b> {clue.title.replace(/^The /, '')}
              </button>
            ))}
          </>
        )}
      </div>
    </section>
  );
}
