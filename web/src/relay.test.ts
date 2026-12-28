import { afterEach, describe, expect, it, vi } from 'vitest';
import { DTMF_FREQUENCIES, DTMF_KEYS, Speaker, cuePath, sentenceBoundary, spokenPrefix } from './audio';
import { isUnsaved, utcStamp } from './components/InterceptTranscript';
import { CHART_PLOTS, plotted } from './components/NauticalChart';
import { FIELD_NOTES, cordPath, patchDigits } from './components/SwitchboardPanel';
import { VU_MAX_DB, VU_MIN_DB, needleAngle, reelSpeed, vuLevel } from './components/TapeDeck';
import {
  SESSION_KEY, TokenAssembler, getSessionId, isValidSessionId, newCallSid, parseRelayFrame,
} from './relayClient';
import type { TranscriptTurn } from './types';

const sources = import.meta.glob(['./**/*.{ts,tsx}', '!./**/*.test.ts'], {
  query: '?raw', import: 'default', eager: true,
}) as Record<string, string>;
const styles = Object.values(
  import.meta.glob('./styles.css', { query: '?raw', import: 'default', eager: true }) as Record<string, string>,
)[0];

const LINE = 'Maren here. The radar log is on my desk.';

afterEach(() => vi.useRealTimers());

describe('DTMF', () => {
  it('uses the ITU-T row and column grid for all 12 keys', () => {
    const rows = [697, 770, 852, 941];
    const columns = [1209, 1336, 1477];
    DTMF_KEYS.forEach((key, index) => {
      expect(DTMF_FREQUENCIES[key]).toEqual([rows[Math.floor(index / 3)], columns[index % 3]]);
    });
    expect(DTMF_KEYS).toHaveLength(12);
  });
});

describe('interrupt slicing', () => {
  it('keeps a literal prefix that ends on the word being spoken', () => {
    const prefix = spokenPrefix(LINE, LINE.indexOf('radar') + 2);
    expect(prefix).toBe('Maren here. The radar');
    expect(LINE.startsWith(prefix)).toBe(true);
  });

  it('handles the start, the end and out of range offsets', () => {
    expect(spokenPrefix(LINE, 0)).toBe('');
    expect(spokenPrefix(LINE, -4)).toBe('');
    expect(spokenPrefix(LINE, 999)).toBe(LINE);
  });

  it('does not take the next word when the offset is on a space', () => {
    expect(spokenPrefix(LINE, 'Maren here. '.length)).toBe('Maren here.');
  });

  it('finds complete sentences only', () => {
    expect(sentenceBoundary(LINE, 0)).toBe('Maren here. '.length);
    expect(sentenceBoundary('No full stop yet', 0)).toBe(0);
  });

  it('captures what was heard when a speaker is cut off mid-sentence', async () => {
    vi.useFakeTimers();
    const changes: boolean[] = [];
    const speaker = new Speaker((active) => changes.push(active), () => Promise.resolve(), null);
    speaker.update(LINE, true);
    await vi.advanceTimersByTimeAsync(1100);
    const prefix = speaker.interrupt();
    expect(prefix.length).toBeGreaterThan(5);
    expect(prefix.length).toBeLessThan(LINE.length);
    expect(LINE.startsWith(prefix)).toBe(true);
    expect(speaker.active).toBe(false);
    expect(changes.at(-1)).toBe(false);
  });

  it('goes idle after speaking a streamed turn to the end', async () => {
    vi.useFakeTimers();
    const speaker = new Speaker(undefined, () => Promise.resolve(), null);
    speaker.update('Maren here. ', false);
    speaker.update(LINE, true);
    expect(speaker.active).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(speaker.active).toBe(false);
  });
});

describe('ConversationRelay stream', () => {
  it('assembles tokens until last:true and then starts clean', () => {
    const assembler = new TokenAssembler();
    expect(assembler.push({ token: 'Radio ', last: false })).toEqual({ text: 'Radio ', done: false });
    assembler.push({ token: 'archive.', last: false });
    expect(assembler.push({ token: '', last: true })).toEqual({ text: 'Radio archive.', done: true });
    expect(assembler.push({ token: 'Next', last: false }).text).toBe('Next');
  });

  it('drops a cancelled partial reply', () => {
    const assembler = new TokenAssembler();
    assembler.push({ token: 'stale ', last: false });
    assembler.abort();
    expect(assembler.push({ token: 'fresh', last: true }).text).toBe('fresh');
  });

  it('accepts server frames and rejects malformed input', () => {
    expect(parseRelayFrame('{"type":"language","ttsLanguage":"fr-FR","transcriptionLanguage":"fr-FR"}'))
      .toMatchObject({ ttsLanguage: 'fr-FR' });
    expect(parseRelayFrame('{"type":"play","source":"/audio/ring.wav","loop":false}')?.type).toBe('play');
    expect(parseRelayFrame('{"type":"text"}')).toBeNull();
    expect(parseRelayFrame('not json')).toBeNull();
  });

  it('only fetches wav cues under /audio', () => {
    expect(cuePath('/audio/vault_denied.wav')).toBe('/audio/vault_denied.wav');
    expect(cuePath('https://station.example/audio/ring.wav')).toBe('/audio/ring.wav');
    expect(cuePath('/audio/../secret')).toBeNull();
    expect(cuePath('/api/health')).toBeNull();
  });

  it('hides the live row once the server has saved the turn', () => {
    const saved = { role: 'assistant', text: 'Maren here.', interrupted_tail: ' Go on.' } as TranscriptTurn;
    const live = { text: 'Maren here. Go on.', extension: '0', language: 'en-US' } as const;
    expect(isUnsaved(live, [saved])).toBe(false);
    expect(isUnsaved(live, [])).toBe(true);
  });
});

describe('hardware deck', () => {
  it('sweeps the VU needle symmetrically and compresses the low end like a real meter', () => {
    expect(needleAngle(VU_MIN_DB)).toBeCloseTo(-46);
    expect(needleAngle(VU_MAX_DB)).toBeCloseTo(46);
    expect(needleAngle(-40)).toBe(needleAngle(VU_MIN_DB));
    expect(needleAngle(0)).toBeGreaterThan(15);
    expect(needleAngle(-10) - needleAngle(-20)).toBeLessThan(needleAngle(0) - needleAngle(-10));
    expect(vuLevel('idle', 3, 0)).toBe(VU_MIN_DB);
  });

  it('runs the reels only while a speaker talks and jolts them back on a cut-in', () => {
    expect(reelSpeed('speaking', 0)).toBeGreaterThan(0);
    expect(reelSpeed('idle', 0)).toBe(0);
    expect(reelSpeed('listening', 500)).toBe(0);
    expect(reelSpeed('interrupted', 50)).toBeLessThan(0);
    expect(reelSpeed('interrupted', 900)).toBe(0);
  });

  it('offers at most two field-note leads per extension', () => {
    for (const leads of Object.values(FIELD_NOTES)) {
      expect(leads.length).toBeGreaterThan(0);
      expect(leads.length).toBeLessThanOrEqual(2);
      for (const lead of leads) expect(Boolean(lead.prompt) !== Boolean(lead.digits)).toBe(true);
    }
    expect(FIELD_NOTES['3'][0].digits?.join('')).toBe('*7419');
  });

  it('leaves the vault with star, pound, extension and patches directly elsewhere', () => {
    expect(patchDigits('3', '1')).toEqual(['*', '#', '1']);
    expect(patchDigits('0', '2')).toEqual(['2']);
    expect(patchDigits('3', '3')).toEqual(['3']);
  });

  it('hangs the patch cord below both sockets without leaving the bay', () => {
    const { d, control } = cordPath([30, 70], [400, 70], 110);
    expect(d).toBe('M30 70 Q215 110 400 70');
    expect(control[1]).toBeLessThanOrEqual(110);
    expect(cordPath([30, 70], [90, 70], 200).control[1]).toBeGreaterThan(70);
  });
});

describe('records desk', () => {
  it('plots every story clue on the chart, once, in unlock order', () => {
    expect(Object.keys(CHART_PLOTS)).toEqual([
      'logbook_gap', 'manifest_weight', 'french_cable', 'tape4_erasure', 'viktor_alibi', 'vault_suffix', 'blackbox_tape4',
    ]);
    expect(plotted(['french_cable', 'unknown', 'logbook_gap', 'french_cable'])).toEqual(['french_cable', 'logbook_gap']);
    expect(plotted([])).toEqual([]);
  });

  it('stamps teleprinter entries in UTC', () => {
    expect(utcStamp(0)).toBe('00:00:00Z');
    expect(utcStamp(76_440)).toBe('21:14:00Z');
  });
});

describe('session identity', () => {
  it('matches the server rules', () => {
    expect(isValidSessionId('station9-1a2b3c4d')).toBe(true);
    for (const bad of ['', 'live', 'a'.repeat(64), 'has space', 'x/y', 'a'.repeat(129)]) {
      expect(isValidSessionId(bad)).toBe(false);
    }
  });

  it('creates once, persists, and replaces an invalid stored id', () => {
    const store = new Map<string, string>([[SESSION_KEY, 'live']]);
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
    };
    const id = getSessionId(storage);
    expect(id).toMatch(/^station9-[a-f0-9]{8}$/);
    expect(getSessionId(storage)).toBe(id);
    expect(newCallSid()).toMatch(/^SIM-[A-Za-z0-9-]+$/);
  });
});

describe('source hygiene', () => {
  it('has no side stripes, glows or forced uppercase', () => {
    expect(styles.length).toBeGreaterThan(1000);
    expect(styles).not.toMatch(/border-left/);
    expect(styles).not.toMatch(/text-shadow|drop-shadow|box-shadow:\s*0 0/);
    expect(styles).not.toMatch(/text-transform:\s*uppercase/);
  });

  it('ships no debug logging or raw HTML injection', () => {
    expect(Object.keys(sources).length).toBeGreaterThan(8);
    for (const source of Object.values(sources)) {
      expect(source).not.toMatch(/console\.log|debugger|dangerouslySetInnerHTML/);
    }
  });
});
