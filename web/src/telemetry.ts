import type { Language, Latency, ProtocolEvent, TranscriptTurn } from './types';

/** Protocol frames the console holds, so telemetry covers a whole case and not only its last replies. */
export const FRAMES_KEPT = 2000;

/** Result of the call's WebSocket signature check, or null when no call setup is in view. */
export type Signature = 'verified' | 'simulator' | null;

export interface RelayTelemetry {
  frames: number;
  lastTtftMs: number | null;
  averageTtftMs: number | null;
  ttftSamples: number;
  rollbacks: number;
  rolledBackChars: number;
  languageSwitches: number;
  lastSwitch: { from: Language; to: Language } | null;
  /** Every key the caller pressed, in order. */
  dtmfKeys: string;
  errorRecoveries?: number;
  silenceReprompts: number;
  signature: Signature;
}

export interface VoiceWaterfall {
  ttftLastMs: number | null;
  ttftP50Ms: number | null;
  ttftP95Ms: number | null;
  turnLastMs: number | null;
  turnP50Ms: number | null;
  turnP95Ms: number | null;
  cutoverLastMs: number | null;
  cutoverP50Ms: number | null;
  cutoverCount: number;
}

/** Nearest-rank percentile in milliseconds, rounded to 1 decimal place. */
export function percentileMs(samples: readonly number[], p: number): number | null {
  if (!samples.length) return null;
  const ordered = [...samples].sort((a, b) => a - b);
  const idx = Math.max(0, Math.min(ordered.length - 1, Math.ceil((p / 100) * ordered.length) - 1));
  return Math.round(ordered[idx] * 10) / 10;
}

/** Compact millisecond formatting matching recessed hardware gauges. */
export function formatLatencyMs(value: number | null): string {
  if (value === null) return '—';
  if (value > 0 && value < 1) return '<1 ms';
  if (value >= 100) return `${Math.round(value)} ms`;
  return `${Math.round(value * 10) / 10} ms`;
}

/**
 * Combines server-measured TTFT, full turn duration, and barge-in cutover percentiles with
 * transcript-level fallback so the Protocol Inspector waterfall works offline and live.
 */
export function voiceWaterfall(
  turns: readonly TranscriptTurn[],
  latency?: Latency | null,
): VoiceWaterfall {
  const turnTtfts = turns.flatMap((turn) => (turn.latency_ms === null ? [] : [turn.latency_ms]));
  const ttft = latency?.ttft;
  const turn = latency?.turn;
  const cutover = latency?.bargeInCutover;
  return {
    ttftLastMs: ttft?.lastMs ?? latency?.lastTtftMs ?? turnTtfts.at(-1) ?? null,
    ttftP50Ms: ttft?.p50Ms ?? percentileMs(turnTtfts, 50),
    ttftP95Ms: ttft?.p95Ms ?? percentileMs(turnTtfts, 95),
    turnLastMs: turn?.lastMs ?? null,
    turnP50Ms: turn?.p50Ms ?? null,
    turnP95Ms: turn?.p95Ms ?? null,
    cutoverLastMs: cutover?.lastMs ?? null,
    cutoverP50Ms: cutover?.p50Ms ?? null,
    cutoverCount: cutover?.count ?? 0,
  };
}

/**
 * Readouts for the Protocol Inspector. DTMF, language and signature come from the relay frames;
 * latency and rolled-back text come from the replies the server saved from those frames.
 */
export function relayTelemetry(
  events: readonly ProtocolEvent[], turns: readonly TranscriptTurn[], latency?: Latency | null,
): RelayTelemetry {
  const latencies = turns.flatMap((turn) => (turn.latency_ms === null ? [] : [turn.latency_ms]));
  const cuts = turns.filter((turn) => turn.cut && turn.unheard_chars > 0);
  let language: Language = 'en-US';
  let languageSwitches = 0;
  let lastSwitch: RelayTelemetry['lastSwitch'] = null;
  let dtmfKeys = '';
  let errorRecoveries = 0;
  let signature: Signature = null;

  for (const { direction, frame_type: type, payload } of events) {
    if (type === 'setup') {
      // Every call opens in English, and the server records whether Twilio signed its handshake.
      language = 'en-US';
      signature = payload.signatureVerified === true ? 'verified'
        : payload.signatureVerified === false ? 'simulator' : null;
    } else if (type === 'dtmf' && direction === 'inbound' && typeof payload.digit === 'string') {
      dtmfKeys += payload.digit;
    } else if (type === 'error' && direction === 'inbound') {
      errorRecoveries += 1;
    } else if (type === 'language' && direction === 'outbound') {
      const next = payload.ttsLanguage;
      // A patch can resend the current language to refresh the voice, which is not a switch.
      if ((next === 'en-US' || next === 'fr-FR') && next !== language) {
        languageSwitches += 1;
        lastSwitch = { from: language, to: next };
        language = next;
      }
    }
  }

  return {
    frames: events.length,
    lastTtftMs: latencies.at(-1) ?? null,
    averageTtftMs: latencies.length
      ? Math.round((latencies.reduce((sum, value) => sum + value, 0) / latencies.length) * 10) / 10 : null,
    ttftSamples: latencies.length,
    rollbacks: cuts.length,
    rolledBackChars: cuts.reduce((sum, turn) => sum + turn.unheard_chars, 0),
    languageSwitches,
    lastSwitch,
    dtmfKeys,
    errorRecoveries,
    silenceReprompts: latency?.silenceReprompts ?? 0,
    signature,
  };
}
