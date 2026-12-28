import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { X } from 'lucide-react';
import type { Station } from '../useStation';

function Sheet({ title, className, onClose, children }: {
  title: string; className: string; onClose: () => void; children: ReactNode;
}) {
  return (
    <div className="overlay" onClick={(event) => event.target === event.currentTarget && onClose()}>
      <div className={className} role="dialog" aria-modal="true" aria-label={title}>
        <div className="panel-head">
          <h2>{title}</h2>
          <button type="button" className="icon" onClick={onClose} aria-label="Close" autoFocus><X size={18} /></button>
        </div>
        {children}
      </div>
    </div>
  );
}

export function ProtocolDrawer({ station, onClose }: { station: Station; onClose: () => void }) {
  const [hideTokens, setHideTokens] = useState(false);
  const [key, setKey] = useState('');
  const { snapshot, events, health, operator } = station;
  const shown = events.filter((event) => !(hideTokens && event.frame_type === 'text')).reverse();
  const ms = (value: number | null | undefined) => (value == null ? 'none yet' : `${value} ms`);

  const follow = (event: FormEvent) => {
    event.preventDefault();
    station.followLiveCalls(key);
    setKey('');
  };

  return (
    <Sheet title="Protocol Inspector" className="drawer" onClose={onClose}>
      <dl className="stats">
        <div><dt>Last TTFT</dt><dd className="mono">{ms(snapshot?.latency.lastTtftMs)}</dd></div>
        <div><dt>Average TTFT</dt><dd className="mono">{ms(snapshot?.latency.averageTtftMs)}</dd></div>
        <div><dt>Samples</dt><dd className="mono">{snapshot?.latency.samples ?? 0}</dd></div>
        <div><dt>Interrupt rollbacks</dt><dd className="mono">{snapshot?.state.interruptionCount ?? 0}</dd></div>
        <div>
          <dt>HMAC security</dt>
          <dd>
            {!health ? 'Unknown' : health.twilioConfigured
              ? 'HMAC-SHA1 Twilio signatures; local simulator admitted by origin'
              : 'Twilio not configured; local simulator admitted by origin'}
          </dd>
        </div>
        <div><dt>Dialogue provider</dt><dd>{health?.llmProvider ?? 'Unknown'}</dd></div>
      </dl>
      <form className="operator" onSubmit={follow}>
        <label htmlFor="console-key">Watch Twilio calls (operator console key)</label>
        <input id="console-key" type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} />
        <button type="submit" className="button" disabled={!key}>Follow</button>
        <span>{operator === 'on' ? 'Following live calls' : operator === 'connecting' ? 'Connecting' : 'Off'}</span>
      </form>
      <label className="check">
        <input type="checkbox" checked={hideTokens} onChange={(e) => setHideTokens(e.target.checked)} />
        Hide text token frames
      </label>
      <ol className="frames">
        {shown.length === 0 && <li className="empty">No frames recorded.</li>}
        {shown.map((event) => (
          <li key={event.id} className={event.frame_type === 'interrupt' ? 'alarm' : ''}>
            <header>
              <strong>{event.direction === 'inbound' ? 'Caller → server' : 'Server → caller'}</strong>
              <span>{event.frame_type}</span>
              <time className="mono">{new Date(event.created_at * 1000).toLocaleTimeString('en-GB')}</time>
            </header>
            <pre>{JSON.stringify(event.payload)}</pre>
          </li>
        ))}
      </ol>
    </Sheet>
  );
}

export function OutboundModal({ station, onClose }: { station: Station; onClose: () => void }) {
  const [to, setTo] = useState('');
  const [key, setKey] = useState('');
  const [status, setStatus] = useState<{ error: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const valid = /^\+[1-9][0-9]{1,14}$/.test(to);

  useEffect(() => setStatus(null), [to, key]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    try {
      const result = await station.callOut(to, key);
      setStatus({ error: false, text: `Calling now (${result.callSid}). The case file follows that number.` });
    } catch (error) {
      setStatus({ error: true, text: (error as Error).message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet title="Outbound callback" className="modal" onClose={onClose}>
      <form onSubmit={submit}>
        <label htmlFor="destination">Your phone number, E.164 format</label>
        <input id="destination" className="mono" type="tel" placeholder="+4712345678" value={to}
          onChange={(e) => setTo(e.target.value.trim())} />
        <label htmlFor="outbound-key">Outbound authorization key</label>
        <input id="outbound-key" type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} />
        <button type="submit" className="button primary" disabled={!valid || !key || busy}>
          {busy ? 'Requesting call' : 'Call me'}
        </button>
        {status && <p role="status" className={status.error ? 'error' : 'solved'}>{status.text}</p>}
      </form>
    </Sheet>
  );
}
