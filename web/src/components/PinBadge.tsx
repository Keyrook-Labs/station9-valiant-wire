import { useEffect, useState } from 'react';
import { callLabel, shareLink } from '../livePin';
import type { Station } from '../useStation';

/** The header plate for a pinned or watched call, with the manual Switch and Unpin keys. */
export function PinBadge({ station }: { station: Station }) {
  const { pin, liveCalls, watch, snapshot } = station;
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  if (!pin) {
    return (
      <span className="pin-badge waiting" role="status">
        <i className={`led ${watch === 'on' ? 'ready' : 'ringing'}`} />
        Watching phone calls
        <button type="button" onClick={station.stopWatching}>Stop</button>
      </span>
    );
  }
  const others = (liveCalls ?? []).filter((id) => id !== pin.id).length;
  const copy = () => {
    void navigator.clipboard?.writeText(shareLink(location.origin, pin.id)).then(() => setCopied(true), () => undefined);
  };
  return (
    <span className="pin-badge" role="status">
      <strong title={`Held on ${pin.id}. Other calls cannot take over this console.`}>
        Pinned to Call {callLabel(pin.id)}
      </strong>
      {snapshot && !snapshot.active && <em>ended</em>}
      {others > 0 && (
        <button type="button" onClick={station.switchCall} title="Move to another call on the line">
          Switch ({others})
        </button>
      )}
      <button type="button" onClick={station.unpin} title="Return to this browser's own case">Unpin</button>
      <button type="button" onClick={copy} title="Copy a link that opens the console on this call">
        {copied ? 'Copied' : 'Copy link'}
      </button>
    </span>
  );
}
