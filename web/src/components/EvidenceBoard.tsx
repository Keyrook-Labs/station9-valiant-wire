import { useEffect, useRef } from 'react';
import { timelineConflict, type TimelineConflict } from '../investigation';
import type { Snapshot } from '../types';

/** The two timestamps side by side, on a typed slip next to the stamp that opens it. */
function ConflictStrip({ conflict }: { conflict: TimelineConflict }) {
  return (
    <div className="conflict" id="timeline-conflict" role="group" aria-label="Timeline conflict">
      <ul>
        {conflict.sides.map((side) => (
          <li key={side.witness}>
            <strong>{side.witness}</strong> · {side.account ?? <span className="withheld">not yet on file</span>}
          </li>
        ))}
      </ul>
      <p>
        {conflict.overlapMinutes === null ? 'one account still missing'
          : <><b>{conflict.overlapMinutes} min</b> inside his alibi</>}
      </p>
    </div>
  );
}

export function EvidenceBoard({ snapshot, selected = null, onPick, conflictOpen = false, onToggleConflict, onDossier }: {
  snapshot: Snapshot | null;
  selected?: string | null;
  onPick: (id: string) => void;
  conflictOpen?: boolean;
  onToggleConflict: () => void;
  /** Opens the incident dossier. */
  onDossier?: () => void;
}) {
  const state = snapshot?.state;
  const clues = snapshot?.clues ?? [];
  const total = clues.length || 7;
  const unlocked = clues.filter((clue) => clue.unlocked).length;
  const solved = state?.caseSolved || state?.unlockedClues.includes('blackbox_tape4');
  const conflict = state ? timelineConflict(state) : null;
  const comparing = conflict !== null && conflictOpen;
  const calls = state?.callCount ?? 0;
  // A closed case already says what the returning-caller note would, and at 1280×800 there is no room for it.
  const reminder = state && calls > 1 && !solved;
  const body = useRef<HTMLDivElement>(null);

  // A clue picked on the chart can sit below the fold on a shorter screen.
  useEffect(() => {
    if (selected) body.current?.querySelector(`[data-clue="${selected}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [selected]);

  return (
    <section className="ledger" aria-label="Case ledger">
      <div className="panel-head">
        <h2>Archival case ledger<span className="ledger-vessel"> · MV Valiant</span></h2>
        {onDossier && (
          <button type="button" className={`dossier-tab${solved ? ' declassified' : ''}`} onClick={onDossier}
            aria-label="Case Dossier"
            title={solved ? 'Open the declassified 1987 incident report' : 'Open the incident report in progress'}>
            <span className="dossier-word">Case </span>Dossier
          </button>
        )}
        <span className="tally" aria-label={`${unlocked} of ${total} clues recovered`}>
          {Array.from({ length: total }, (_, index) => <i key={index} className={index < unlocked ? 'on' : ''} />)}
          <span className="mono">{unlocked}/{total}</span>
        </span>
      </div>
      <div className="ledger-body" ref={body}>
        {(solved || conflict || reminder) && (
          <div className="ledger-marks">
            {conflict && (
              <div role="status">
                <button type="button" className="stamp" aria-expanded={conflictOpen} aria-controls={comparing ? 'timeline-conflict' : undefined}
                  title="Compare the two timestamps" onClick={onToggleConflict}>
                  <strong>CONTRADICTION</strong>
                  <span className="mono">viktor_timeline <span aria-hidden="true">{conflictOpen ? '▴' : '▾'}</span></span>
                </button>
              </div>
            )}
            {comparing && <ConflictStrip conflict={conflict} />}
            {solved && !comparing && (
              <p className="seal" role="status">
                <strong>CASE CLOSED</strong>
                <span>Tape 4 recovered · {calls > 1 ? `call #${calls}` : 'filed Station 9'}</span>
              </p>
            )}
            {reminder && !comparing && (
              <blockquote className="memory">
                <span>Call #{calls}, returning caller.</span>{' '}
                {state.previousCallSummary || 'Your investigation is still open.'}
              </blockquote>
            )}
          </div>
        )}
        <ol className="clues">
          {clues.map((clue, index) => (
            <li key={clue.id} data-clue={clue.id}
              className={clue.unlocked ? `unlocked${selected === clue.id ? ' picked' : ''}` : 'locked'}>
              <header>
                <span className="mono">{String(index + 1).padStart(2, '0')}</span>
                <h3>
                  {clue.unlocked ? (
                    <button type="button" className="clue-pick" aria-current={selected === clue.id || undefined}
                      title="Show on the chart and the wire intercept" onClick={() => onPick(clue.id)}>
                      {clue.title}
                    </button>
                  ) : clue.title}
                </h3>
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
