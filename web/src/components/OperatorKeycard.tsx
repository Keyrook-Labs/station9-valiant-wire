import { useEffect, useLayoutEffect, useRef } from 'react';
import { X } from 'lucide-react';
import { SHORTCUT_LEGEND } from '../shortcuts';

export const KEYCARD_ID = 'operator-keycard';

/** A brass-and-cardboard reference plate. It is not modal, so the keys it lists work while it is up. */
export function OperatorKeycard({ muted, onClose }: { muted: boolean; onClose: () => void }) {
  const card = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;

  // Focus the plate and not its close key, so `?` still reaches the router. Focus goes back on the way out.
  useLayoutEffect(() => {
    const plate = card.current!;
    const before = document.activeElement as HTMLElement | null;
    plate.focus();
    return () => {
      if (plate.contains(document.activeElement)) before?.focus();
    };
  }, []);

  useEffect(() => {
    const outside = (event: PointerEvent) => {
      if (!(event.target as Element).closest(`#${KEYCARD_ID}, [aria-controls="${KEYCARD_ID}"]`)) close.current();
    };
    window.addEventListener('pointerdown', outside);
    return () => window.removeEventListener('pointerdown', outside);
  }, []);

  return (
    <div className="keycard" id={KEYCARD_ID} role="dialog" aria-labelledby="keycard-title" tabIndex={-1} ref={card}>
      <header className="keycard-plate">
        <i className="screw" /><i className="screw" /><i className="screw" /><i className="screw" />
        <h2 id="keycard-title">OPERATOR KEYCARD</h2>
        <p>Station 9 switchboard · November 1987</p>
        <button type="button" onClick={onClose} aria-label="Close keycard"><X size={14} /></button>
      </header>
      <dl className="keycard-keys">
        {SHORTCUT_LEGEND.map(({ key, action }) => (
          <div key={key}>
            <dt><kbd>{key}</kbd></dt>
            <dd>{action}{key === 'M' && <em> · now {muted ? 'muted' : 'on'}</em>}</dd>
          </div>
        ))}
      </dl>
      <p className="keycard-note">
        0 to 3 patch during a call. Keys rest while you type or an on-screen key holds focus. Ctrl, ⌘ and Alt stay
        with your browser.
      </p>
    </div>
  );
}
