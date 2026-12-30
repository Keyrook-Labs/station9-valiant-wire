import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ALL_CLUES, caseSnapshot } from './caseFixture';
import { ProtocolDrawer } from './components/ProtocolDrawer';
import { buildDossier } from './dossier';
import { formatLatencyMs, percentileMs, voiceWaterfall } from './telemetry';
import type { Station } from './useStation';

describe('voice link waterfall telemetry', () => {
  it('computes nearest-rank percentiles and formats sub-millisecond readings cleanly', () => {
    expect(percentileMs([], 50)).toBeNull();
    expect(percentileMs([12, 18, 25, 42], 50)).toBe(18);
    expect(percentileMs([12, 18, 25, 42], 95)).toBe(42);
    expect(formatLatencyMs(null)).toBe('—');
    expect(formatLatencyMs(0.4)).toBe('<1 ms');
    expect(formatLatencyMs(14.6)).toBe('14.6 ms');
  });

  it('renders live TTFT p50/p95, turn duration, and barge-in cutover inside ProtocolDrawer and CaseDossier', () => {
    const snap = caseSnapshot(ALL_CLUES, { interruptions: 1 });
    snap.latency = {
      samples: 3,
      lastTtftMs: 21,
      averageTtftMs: 18,
      ttft: { count: 3, lastMs: 21, avgMs: 18, p50Ms: 19, p95Ms: 21 },
      turn: { count: 3, lastMs: 74, avgMs: 68, p50Ms: 66, p95Ms: 74 },
      bargeInCutover: { count: 1, lastMs: 1.4, avgMs: 1.4, p50Ms: 1.4, p95Ms: 1.4 },
      silenceReprompts: 2,
    };

    const wf = voiceWaterfall(snap.transcripts, snap.latency);
    expect(wf).toMatchObject({ ttftP50Ms: 19, ttftP95Ms: 21, turnP50Ms: 66, cutoverLastMs: 1.4, cutoverCount: 1 });

    const html = renderToStaticMarkup(createElement(ProtocolDrawer, {
      station: {
        snapshot: snap,
        events: [],
        health: { llmProvider: 'mock', liveView: true },
        watch: 'off',
        transport: 'simulator',
        phase: 'connected',
        partialPrompt: 'Calling from [phone] / [email] — check Tape Four erasure at 21:22',
      } as unknown as Station,
      onClose: () => undefined,
      initialPreflight: {
        service: 'station9-valiant-wire',
        version: '2.2.0',
        status: 'demo',
        live_ready: false,
        checks: {
          twilio_webhook_signature: { enforced: false, auth_token_configured: false, ready: false },
          conversation_relay_wss: { path: '/ws/relay', https_base_configured: false, ready: false },
          voice_sdk_browser_token: { path: '/api/twilio/token', configured: false, ready: false },
          outbound_calling: { enabled: false, ready: false },
          llm_provider: { provider: 'mock', mode: 'mock', ready: false },
          sqlite_write: { journal_mode: 'wal', writable: true, ready: true },
          audio_cues: { present: 5, expected: 5, ready: true },
        },
      },
    }));
    expect(html).toContain('Voice link waterfall');
    expect(html).toContain('· 2 check-ins');
    expect(html).toContain('id="sim-silence-nudge"');
    expect(html).toContain('id="sim-partial-caption"');
    expect(html).toContain('Test Live Caption');
    expect(html).toContain('id="preflight-card"');
    expect(html).toContain('id="preflight-refresh"');
    expect(html).toContain('DEMO MODE');
    expect(html).toContain('SQLite WAL · ok');
    expect(html).toContain('Audio Cues · 5/5 WAV');
    expect(html).toContain('LIVE WIRE CAPTION:');
    expect(html).toContain('[phone]');
    expect(html).toContain('p50 19 · p95 21');
    expect(html).toContain('66 ms');
    expect(html).toContain('cut 1.4 ms');

    const dossier = buildDossier(snap, 76_500_000);
    expect(dossier.telemetry.some(([label, value]) => label === 'Voice link latency' && value.includes('TTFT p50 19 / p95 21 ms') && value.includes('Turn p50 66 ms') && value.includes('Cutover 1.4 ms'))).toBe(true);
  });
});
