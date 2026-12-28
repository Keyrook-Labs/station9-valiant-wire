import type { Snapshot } from '../types';

export function EvidenceBoard({ snapshot }: { snapshot: Snapshot | null }) {
  const state = snapshot?.state;
  const clues = snapshot?.clues ?? [];
  const total = clues.length || 7;
  const unlocked = clues.filter((clue) => clue.unlocked).length;
  const solved = state?.caseSolved || state?.unlockedClues.includes('blackbox_tape4');
  const contradiction = state?.contradictions.includes('viktor_timeline');

  return (
    <section className="ledger" aria-label="Case ledger">
      <div className="panel-head">
        <h2>Archival case ledger · MV Valiant</h2>
        <span className="tally" aria-label={`${unlocked} of ${total} clues recovered`}>
          {Array.from({ length: total }, (_, index) => <i key={index} className={index < unlocked ? 'on' : ''} />)}
          <span className="mono">{unlocked}/{total}</span>
        </span>
      </div>
      <div className="ledger-body">
        {(solved || contradiction || (state && state.callCount > 1)) && (
          <div className="ledger-marks">
            {solved && (
              <p className="seal" role="status">
                <strong>CASE CLOSED</strong>
                <span>Tape 4 recovered · filed Station 9</span>
              </p>
            )}
            {contradiction && (
              <p className="stamp" role="status">
                <strong>CONTRADICTION</strong>
                <span className="mono">viktor_timeline</span>
              </p>
            )}
            {state && state.callCount > 1 && (
              <blockquote className="memory">
                <span>Call #{state.callCount}, returning caller.</span>{' '}
                {state.previousCallSummary || 'Your investigation is still open.'}
              </blockquote>
            )}
          </div>
        )}
        <ol className="clues">
          {clues.map((clue, index) => (
            <li key={clue.id} className={clue.unlocked ? 'unlocked' : 'locked'}>
              <header>
                <span className="mono">{String(index + 1).padStart(2, '0')}</span>
                <h3>{clue.title}</h3>
                <span className="mono">EXT {clue.extension}</span>
              </header>
              {clue.unlocked ? <p>{clue.description}</p> : (
                <div className="redacted" aria-label="Not yet recovered"><i /><i /></div>
              )}
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}
