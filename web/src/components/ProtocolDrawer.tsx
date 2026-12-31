import { useCallback, useEffect, useRef, useState, type ChangeEvent, type FormEvent, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { exportWireLogDetailed } from '../auditExport';
import { formatSealCheckMessage, verifyAuditSeal } from '../auditSeal';
import {
  formatLatencyMs, relayTelemetry, voiceWaterfall, type RelayTelemetry, type Signature, type VoiceWaterfall,
} from '../telemetry';
import type { Station } from '../useStation';

export interface Station9Preflight {
  service: string;
  version: string;
  status: 'live-ready' | 'demo' | string;
  live_ready: boolean;
  checks: {
    twilio_webhook_signature: { enforced: boolean; auth_token_configured: boolean; ready: boolean };
    conversation_relay_wss: { path: string; https_base_configured: boolean; ready: boolean };
    voice_sdk_browser_token: { path: string; configured: boolean; ready: boolean };
    outbound_calling: { enabled: boolean; ready: boolean };
    llm_provider: { provider: string; mode: string; ready: boolean };
    sqlite_write: { journal_mode: string; writable: boolean; ready: boolean };
    audio_cues: { present: number; expected: number; ready: boolean };
  };
}

/** Frames drawn in the raw list. Telemetry reads every frame the console holds. */
const FRAMES_SHOWN = 300;

function Sheet({ title, className, onClose, masthead, badge, children }: {
  title: string; className: string; onClose: () => void; masthead?: ReactNode; badge?: ReactNode; children: ReactNode;
}) {
  return (
    <div className="overlay" onClick={(event) => event.target === event.currentTarget && onClose()}>
      <div className={className} role="dialog" aria-modal="true" aria-label={title}>
        <header>
          <div className="panel-head">
            <h2>{title}</h2>
            {badge}
            <button type="button" className="icon" onClick={onClose} aria-label="Close" autoFocus><X size={18} /></button>
          </div>
          {masthead}
        </header>
        {children}
      </div>
    </div>
  );
}

const SIGNATURES: Record<NonNullable<Signature> | 'unknown', { label: string; detail: string }> = {
  verified: { label: 'HMAC verified', detail: "Twilio's HMAC-SHA1 X-Twilio-Signature matched on this call's WebSocket." },
  simulator: { label: 'HMAC off · simulator', detail: 'No Twilio signature on this call. The browser simulator is admitted by origin.' },
  unknown: { label: 'HMAC · no call in view', detail: 'The signature check is read from the call setup frame.' },
};

function HmacBadge({ signature }: { signature: Signature }) {
  const state = signature ?? 'unknown';
  return (
    <span className={`hmac ${state}`} role="status" title={SIGNATURES[state].detail}>
      <i aria-hidden="true" />{SIGNATURES[state].label}
    </span>
  );
}

function Telemetry({ readings, waterfall, provider }: {
  readings: RelayTelemetry; waterfall: VoiceWaterfall; provider: string;
}) {
  const { lastSwitch, dtmfKeys, silenceReprompts } = readings;
  const ttftDisplay = waterfall.ttftLastMs ?? readings.lastTtftMs;
  const scale = Math.max(40, waterfall.turnP50Ms ?? 0, waterfall.turnLastMs ?? 0, ttftDisplay ?? 0, waterfall.cutoverLastMs ?? 0);
  const pct = (value: number | null) => (value === null ? 0 : Math.max(5, Math.min(100, Math.round((value / scale) * 100))));
  const avgSub = waterfall.ttftP50Ms !== null && waterfall.ttftP95Ms !== null
    ? `p50 ${waterfall.ttftP50Ms} · p95 ${waterfall.ttftP95Ms}`
    : `${readings.ttftSamples} timed ${readings.ttftSamples === 1 ? 'reply' : 'replies'}`;
  const cutSub = waterfall.cutoverLastMs !== null
    ? `${readings.rolledBackChars} ch · cut ${formatLatencyMs(waterfall.cutoverLastMs)}`
    : `${readings.rolledBackChars} chars cut`;
  return (
    <section className="telemetry" aria-label="Live ConversationRelay telemetry">
      <dl>
        <div><dt>Last TTFT</dt><dd>{formatLatencyMs(ttftDisplay)}<small>to first token</small></dd></div>
        <div>
          <dt>Avg TTFT</dt>
          <dd>
            {formatLatencyMs(readings.averageTtftMs)}
            <small>{avgSub}</small>
          </dd>
        </div>
        <div><dt>Barge-in rollbacks</dt><dd>{readings.rollbacks}<small>{cutSub}</small></dd></div>
        <div>
          <dt>Language switches</dt>
          <dd>{readings.languageSwitches}<small>{lastSwitch ? `last ${lastSwitch.from} → ${lastSwitch.to}` : 'en-US so far'}</small></dd>
        </div>
        <div className="keys">
          <dt>DTMF keys · {dtmfKeys.length}</dt>
          <dd>{dtmfKeys.slice(-16).split('').join(' ') || '—'}</dd>
        </div>
        <div><dt>Dialogue</dt><dd>{provider}</dd></div>
        <div className="wf-gauge" data-wf="station9">
          <dt>
            Voice link waterfall · p50 / last
            {(readings.errorRecoveries ?? 0) > 0 ? ` · ${readings.errorRecoveries} recovered` : ''}
            {silenceReprompts > 0 ? ` · ${silenceReprompts} check-in${silenceReprompts === 1 ? '' : 's'}` : ''}
          </dt>
          <dd className="wf-grid">
            <span className="wf-cell">
              <em>TTFT</em>
              <i className="wf-track"><b className="wf-fill wf-ttft" style={{ width: `${pct(ttftDisplay)}%` }} /></i>
              <u>{formatLatencyMs(ttftDisplay)}</u>
            </span>
            <span className="wf-cell">
              <em>TURN</em>
              <i className="wf-track"><b className="wf-fill wf-turn" style={{ width: `${pct(waterfall.turnP50Ms ?? waterfall.turnLastMs)}%` }} /></i>
              <u>{formatLatencyMs(waterfall.turnP50Ms ?? waterfall.turnLastMs)}</u>
            </span>
            <span className="wf-cell">
              <em>CUT</em>
              <i className="wf-track"><b className="wf-fill wf-cut" style={{ width: `${pct(waterfall.cutoverLastMs)}%` }} /></i>
              <u>{formatLatencyMs(waterfall.cutoverLastMs)}</u>
            </span>
          </dd>
        </div>
      </dl>
      <p className="mono">Computed live from {readings.frames} relay frames and server-timed turns.</p>
    </section>
  );
}

/** Downloads the server's redacted audit of the case on screen. */
function WireLogExport({ caseId }: { caseId: string | null }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ error: boolean; text: string } | null>(null);
  const verifyRef = useRef<HTMLInputElement | null>(null);

  const save = async (id: string) => {
    setBusy(true);
    setResult(null);
    try {
      const { filename, integrityTag } = await exportWireLogDetailed(id);
      setResult({ error: false, text: `Saved ${filename}${integrityTag ? ` · ${integrityTag}` : ''}` });
    } catch (error) {
      setResult({ error: true, text: `Export failed. ${(error as Error).message}` });
    } finally {
      setBusy(false);
    }
  };

  const onVerifyFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const seal = await verifyAuditSeal(await file.text());
      setResult({ error: seal.status !== 'verified', text: formatSealCheckMessage(file.name, seal) });
    } catch (error) {
      setResult({ error: true, text: `Verification failed. ${(error as Error).message}` });
    }
  };

  return (
    <>
      <button type="button" className="key-button" disabled={!caseId || busy} onClick={() => caseId && void save(caseId)}
        title="This case as station9.audit/v1 JSON, with phone numbers and credentials masked">
        Export Wire Log (.json)
      </button>
      <button type="button" id="verify-audit-seal" className="key-button" onClick={() => verifyRef.current?.click()}
        title="Verify any exported Station 9 audit JSON offline via WebCrypto SHA-256">
        Verify Seal
      </button>
      <input ref={verifyRef} type="file" accept=".json,application/json" style={{ display: 'none' }} onChange={(e) => void onVerifyFile(e)} />
      <p className={`export-status mono${result?.error ? ' error' : ''}`} role="status">{result?.text}</p>
    </>
  );
}

export function ProtocolDrawer({ station, onClose, initialPreflight = null }: {
  station: Station; onClose: () => void; initialPreflight?: Station9Preflight | null;
}) {
  const [hideTokens, setHideTokens] = useState(false);
  const [key, setKey] = useState('');
  const [preflight, setPreflight] = useState<Station9Preflight | null>(initialPreflight);
  const [preflightBusy, setPreflightBusy] = useState(false);
  const { snapshot, events, health, watch = 'off', liveCalls = [], partialPrompt = '' } = station;
  const shown = events.filter((event) => !(hideTokens && event.frame_type === 'text')).reverse();
  const turns = snapshot?.transcripts ?? [];
  const readings = relayTelemetry(events, turns, snapshot?.latency);
  const waterfall = voiceWaterfall(turns, snapshot?.latency);

  const loadPreflight = useCallback(async () => {
    setPreflightBusy(true);
    try {
      const res = await fetch('/api/preflight', { cache: 'no-store' });
      if (res.ok) setPreflight((await res.json()) as Station9Preflight);
    } catch {
      /* offline or SSR test environment */
    } finally {
      setPreflightBusy(false);
    }
  }, []);

  useEffect(() => {
    if (!initialPreflight) void loadPreflight();
  }, [initialPreflight, loadPreflight]);

  const follow = (event: FormEvent) => {
    event.preventDefault();
    if (watch !== 'off') return station.stopWatching();
    station.watchCalls(key);
    setKey('');
  };
  const watching = watch === 'off' ? 'Off' : watch === 'connecting' ? 'Connecting'
    : liveCalls.length ? `${liveCalls.length} on the line` : 'Waiting for a call';

  return (
    <Sheet title="Protocol Inspector" className="drawer" onClose={onClose}
      badge={<HmacBadge signature={readings.signature} />}
      masthead={<Telemetry readings={readings} waterfall={waterfall} provider={health?.llmProvider ?? 'Unknown'} />}>
      <section className="preflight-box" id="preflight-card" aria-label="Twilio live preflight readiness">
        <div className="preflight-head">
          <strong>Twilio Preflight (/api/preflight)</strong>
          <div className="preflight-actions">
            {preflight && (
              <span className={`preflight-pill mono ${preflight.live_ready ? 'is-ready' : 'is-demo'}`}>
                {preflight.live_ready ? 'LIVE READY' : 'DEMO MODE'}
              </span>
            )}
            <button type="button" id="preflight-refresh" className="key-button" onClick={() => void loadPreflight()} disabled={preflightBusy}>
              {preflightBusy ? 'Checking…' : 'Re-check'}
            </button>
          </div>
        </div>
        {preflight && (
          <ul className="preflight-grid mono">
            <li className={preflight.checks.twilio_webhook_signature.ready ? 'is-ok' : 'is-warn'}>
              HMAC · {preflight.checks.twilio_webhook_signature.enforced ? 'enforced' : 'off (sim)'}
            </li>
            <li className={preflight.checks.conversation_relay_wss.ready ? 'is-ok' : 'is-warn'}>
              WSS · {preflight.checks.conversation_relay_wss.path}
            </li>
            <li className={preflight.checks.sqlite_write.ready ? 'is-ok' : 'is-bad'}>
              SQLite {preflight.checks.sqlite_write.journal_mode.toUpperCase()} · {preflight.checks.sqlite_write.writable ? 'ok' : 'err'}
            </li>
            <li className={preflight.checks.llm_provider.ready ? 'is-ok' : 'is-warn'}>
              LLM · {preflight.checks.llm_provider.provider} ({preflight.checks.llm_provider.mode})
            </li>
            <li className={preflight.checks.voice_sdk_browser_token.ready ? 'is-ok' : 'is-warn'}>
              Voice SDK · {preflight.checks.voice_sdk_browser_token.configured ? 'ready' : 'off'}
            </li>
            <li className={preflight.checks.audio_cues.ready ? 'is-ok' : 'is-bad'}>
              Audio Cues · {preflight.checks.audio_cues.present}/{preflight.checks.audio_cues.expected} WAV
            </li>
          </ul>
        )}
      </section>
      <form className="operator" onSubmit={follow}>
        <label htmlFor="console-key">
          <strong>Watch Twilio calls</strong> · read-only PSTN feed (numbers &amp; CallSids masked)
        </label>
        <input id="console-key" type="password" autoComplete="off" value={key} placeholder="Operator key (optional)"
          onChange={(e) => setKey(e.target.value)} />
        <button type="submit" className="key-button"
          disabled={watch === 'off' && health?.liveView === false && !key}>
          {watch === 'off' ? 'Watch' : 'Stop'}
        </button>
        <span role="status">{watching}</span>
      </form>
      <div className="frame-tools">
        <div className="frame-tools-top">
          <label className="check">
            <input type="checkbox" checked={hideTokens} onChange={(e) => setHideTokens(e.target.checked)} />
            Hide tokens
          </label>
          <WireLogExport caseId={snapshot?.sessionId ?? null} />
        </div>
        <div className="frame-tools-drills" role="group" aria-label="Protocol drill buttons">
          <button
            type="button"
            id="sim-line-glitch"
            className="key-button"
            disabled={station.transport !== 'simulator' || station.phase === 'idle'}
            onClick={station.simulateGlitch}
            title="Send a ConversationRelay error frame to test North Sea line-static voice recovery"
          >
            Test Line Glitch
          </button>
          <button
            type="button"
            id="sim-silence-nudge"
            className="key-button"
            disabled={station.transport !== 'simulator' || station.phase !== 'connected'
              || !station.live || station.speaking || station.listening}
            onClick={station.simulateSilenceNudge}
            title="Test the active extension’s silence check-in between turns"
          >
            Test Silence Nudge
          </button>
          <button
            type="button"
            id="sim-partial-caption"
            className="key-button"
            disabled={station.transport !== 'simulator' || station.phase === 'idle'}
            onClick={station.simulatePartialCaption}
            title="Send an interim ConversationRelay speech frame (last: false) with synthetic phone & email to verify redaction"
          >
            Test Live Caption
          </button>
        </div>
      </div>
      {partialPrompt && (
        <div className="drawer-partial mono" role="status" aria-label="Live redacted wire caption">
          <strong>LIVE WIRE CAPTION:</strong> Caller on wire… &ldquo;{partialPrompt}&rdquo;
        </div>
      )}
      <ol className="frames">
        {shown.length === 0 && <li className="empty">No frames recorded.</li>}
        {shown.slice(0, FRAMES_SHOWN).map((event) => (
          <li key={event.id} className={event.frame_type === 'interrupt' ? 'alarm' : ''}>
            <header>
              <strong>{event.direction === 'inbound' ? 'Caller → server' : 'Server → caller'}</strong>
              <span>{event.frame_type}</span>
              <time className="mono">{new Date(event.created_at * 1000).toLocaleTimeString('en-GB')}</time>
            </header>
            <pre>{JSON.stringify(event.payload)}</pre>
          </li>
        ))}
        {shown.length > FRAMES_SHOWN && (
          <li className="empty">The newest {FRAMES_SHOWN} of {shown.length} frames are listed.</li>
        )}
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
