import { BEATS, type BeatId, type DemoStatus } from '../demo';

const CAPTIONS: Record<DemoStatus, string> = {
  idle: 'CASE BEATS',
  waiting: 'GUIDED REPLAY',
  running: 'GUIDED REPLAY',
  seeking: 'WINDING ON',
  arrived: 'BEAT SET',
  solved: 'CASE SOLVED',
  stalled: 'REPLAY HELD',
};

/**
 * Milestone rail for demos and inspection. Each key winds a fresh case on to that beat.
 * Lamps follow the case on screen, and follow the script while one is running.
 */
export function BeatStepper({ reached, beat, status, fresh, onJump }: {
  reached: BeatId[];
  /** The beat a script is working on. */
  beat: BeatId | null;
  status: DemoStatus;
  /** Nothing on file and no call up. */
  fresh: boolean;
  onJump: (beat: BeatId) => void;
}) {
  const scripted = status !== 'idle' && status !== 'arrived' && status !== 'solved';
  // Standby is the current mark only on a fresh case; once play starts it just reads as passed.
  const furthest = [...BEATS].reverse().find((item) => item.id !== 'standby' && reached.includes(item.id))?.id
    ?? (fresh ? 'standby' : null);
  const current = scripted ? beat : furthest;

  return (
    <div className={`beat-rail ${status}`} role="group" aria-label="Investigation beats">
      <span className="engraved" role="status">{CAPTIONS[status]}</span>
      <ol>
        {BEATS.map((item) => {
          const masked = item.id === 'safe' && !reached.includes('safe');
          return (
            <li key={item.id} className={item.id === current ? 'current' : reached.includes(item.id) ? 'done' : ''}>
              <button
                type="button"
                data-beat={item.id}
                title={masked ? 'Jump a fresh case to the vault finale.' : `Jump a fresh case to this beat. ${item.detail}.`}
                aria-current={item.id === current ? 'step' : undefined}
                onClick={() => onJump(item.id)}
              >
                <i aria-hidden="true" />{masked ? 'Vault Opened' : item.label}
              </button>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
