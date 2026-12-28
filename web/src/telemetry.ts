import type { Language, ProtocolEvent, TranscriptTurn } from './types';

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
  signature: Signature;
}

/**
 * Readouts for the Protocol Inspector. DTMF, language and signature come from the relay frames;
 * latency and rolled-back text come from the replies the server saved from those frames.
 */
export function relayTelemetry(events: readonly ProtocolEvent[], turns: readonly TranscriptTurn[]): RelayTelemetry {
  const latencies = turns.flatMap((turn) => (turn.latency_ms === null ? [] : [turn.latency_ms]));
  const tails = turns.flatMap((turn) => (turn.interrupted_tail ? [turn.interrupted_tail] : []));
  let language: Language = 'en-US';
  let languageSwitches = 0;
  let lastSwitch: RelayTelemetry['lastSwitch'] = null;
  let dtmfKeys = '';
  let signature: Signature = null;

  for (const { direction, frame_type: type, payload } of events) {
    if (type === 'setup') {
      // Every call opens in English, and the server records whether Twilio signed its handshake.
      language = 'en-US';
      signature = payload.signatureVerified === true ? 'verified'
        : payload.signatureVerified === false ? 'simulator' : null;
    } else if (type === 'dtmf' && direction === 'inbound' && typeof payload.digit === 'string') {
      dtmfKeys += payload.digit;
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
    rollbacks: tails.length,
    rolledBackChars: tails.reduce((sum, tail) => sum + tail.length, 0),
    languageSwitches,
    lastSwitch,
    dtmfKeys,
    signature,
  };
}
