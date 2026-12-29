import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CHARS_PER_SECOND, DTMF_FREQUENCIES, DTMF_KEYS, Speaker, armFoley, cuePath, foleyReady, playDtmf, playFoley,
  resetFoley, sentenceBoundary, setFoleyMuted, spokenPrefix,
} from './audio';
import { BEATS, DEMO_LINES, VIKTOR_CUT_MS, isDemo } from './demo';
import { isUnsaved, utcStamp } from './components/InterceptTranscript';
import {
  CALLOUTS, CHART_HEIGHT, CHART_PLOTS, CHART_WIDTH, FIXED_LABELS, labelBox, overlaps, plotted,
} from './components/NauticalChart';
import { FIELD_NOTES, cordPath, patchDigits, visibleFieldNotes } from './components/SwitchboardPanel';
import { JOLT_MS, VU_MAX_DB, VU_MIN_DB, needleAngle, reelSpeed, vuLevel } from './components/TapeDeck';
import {
  SESSION_KEY, TokenAssembler, getSessionId, isValidSessionId, newCallSid, parseRelayFrame,
} from './relayClient';
import type { ConsoleMessage, ProtocolEvent, Snapshot, TranscriptTurn } from './types';
import {
  CUT_HOLD_MS, IDLE_DECK, RING_MS, SPEECH_TAIL_MS, STREAM_STALL_MS, demoSessionId, foleyFor, nextRemoteDeck,
  remoteDeadline, remoteMode, type RemoteDeck,
} from './useStation';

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

  it('places a cut by the clock when a background tab has not ticked the timer', () => {
    vi.useFakeTimers();
    const speaker = new Speaker(undefined, () => Promise.resolve(), null);
    speaker.update(LINE, true);
    // The segment starts on the next microtask; then the clock moves on while no timer fires.
    return Promise.resolve().then(() => {
      vi.setSystemTime(Date.now() + 1500);
      expect(speaker.interrupt()).toBe(spokenPrefix(LINE, 1.5 * CHARS_PER_SECOND));
    });
  });

  it('creates no audio context before the first user gesture, so nothing warns', () => {
    const created = vi.fn();
    vi.stubGlobal('AudioContext', class {
      constructor() { created(); }
    });
    vi.stubGlobal('navigator', { userActivation: { hasBeenActive: false } });
    playDtmf('1');
    expect(created).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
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

  it('mutes browser OS speech synthesis by default unless explicitly enabled', () => {
    const speak = vi.fn();
    const cancel = vi.fn();
    const fakeSynth = { speak, cancel, getVoices: () => [] } as unknown as SpeechSynthesis;
    const speaker = new Speaker(undefined, () => Promise.resolve(), fakeSynth);
    expect(speaker.muted).toBe(true);
    speaker.update(LINE, true);
    expect(speak).not.toHaveBeenCalled();
    speaker.setMuted(false);
    expect(speaker.muted).toBe(false);
    speaker.setMuted(true);
    expect(cancel).toHaveBeenCalled();
    speaker.stop();
  });
});

describe('hardware foley', () => {
  afterEach(() => resetFoley());

  it('stays silent until a user gesture arms it, and honours the mute flag', () => {
    resetFoley();
    expect(foleyReady()).toBe(false);
    expect(playFoley('jack')).toBe(false);
    armFoley();
    expect(foleyReady()).toBe(true);
    // No Web Audio in the test runtime, so even an armed gate makes no sound.
    expect(playFoley('solenoid')).toBe(false);
    setFoleyMuted(true);
    expect(foleyReady()).toBe(false);
  });

  it('seats the jack on a patch and ticks the teleprinter on each new turn, never on first load', () => {
    expect(foleyFor(null, { extension: '0', turns: 4 })).toEqual([]);
    expect(foleyFor({ extension: '0', turns: 4 }, null)).toEqual([]);
    expect(foleyFor({ extension: '0', turns: 4 }, { extension: '0', turns: 4 })).toEqual([]);
    expect(foleyFor({ extension: '0', turns: 4 }, { extension: '2', turns: 5 })).toEqual(['jack', 'tick']);
    expect(foleyFor({ extension: '2', turns: 5 }, { extension: '2', turns: 0 })).toEqual([]);
  });

  it('never routes foley through speech synthesis', () => {
    const audio = sources['./audio.ts'];
    const foley = audio.slice(audio.indexOf('export type FoleyKind'), audio.indexOf('/** Extends an offset'));
    expect(foley.length).toBeGreaterThan(500);
    expect(foley).not.toMatch(/speechSynthesis|SpeechSynthesisUtterance/);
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
    const saved = { role: 'assistant', text: 'Maren here.', cut: true } as TranscriptTurn;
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
    expect(reelSpeed('interrupted', JOLT_MS - 1)).toBeLessThan(0);
    expect(reelSpeed('interrupted', JOLT_MS)).toBe(0);
    expect(vuLevel('interrupted', 0, JOLT_MS - 1)).toBe(VU_MAX_DB);
    expect(vuLevel('interrupted', 0, JOLT_MS)).toBe(VU_MIN_DB);
    expect(JOLT_MS).toBe(350);
  });

  it('offers at most two field-note leads per extension', () => {
    for (const leads of Object.values(FIELD_NOTES)) {
      expect(leads.length).toBeGreaterThan(0);
      expect(leads.length).toBeLessThanOrEqual(2);
      for (const lead of leads) expect(Boolean(lead.prompt) !== Boolean(lead.digits)).toBe(true);
    }
    expect(FIELD_NOTES['3'][0].digits?.join('')).toBe('*7419');
    expect(visibleFieldNotes('3', false)).toEqual([]);
    expect(visibleFieldNotes('3', true)).toEqual(FIELD_NOTES['3']);
    // Standby shows extension 0, so its notes give no timestamp away.
    expect(visibleFieldNotes('0', false).map((lead) => lead.label).join()).not.toMatch(/\d\d:\d\d/);
    expect(visibleFieldNotes('0', false)).toEqual(FIELD_NOTES['0']);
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

describe('remote call deck', () => {
  let id = 0;
  const frame = (frame_type: string, payload: Record<string, unknown>, direction: ProtocolEvent['direction'] = 'outbound'):
    ConsoleMessage => ({
      type: 'protocol', sessionId: 'a'.repeat(64),
      event: { id: ++id, direction, frame_type, payload: { type: frame_type, ...payload }, created_at: 0 },
    });
  const rollback: ConsoleMessage = {
    type: 'rollback', sessionId: 'a'.repeat(64), interruptionCount: 1,
    rollback: { turnId: 3, spokenPrefix: 'I was at Pier Two', unheardChars: 13, frames: [] },
  };
  const feed = (messages: [number, ConsoleMessage][]): RemoteDeck =>
    messages.reduce((deck, [at, message]) => nextRemoteDeck(deck, message, at), IDLE_DECK);

  it('rings briefly on the ring cue, queues speech behind it, and ignores other cues', () => {
    const deck = feed([[0, frame('play', { source: 'https://station.example/audio/ring.wav', loop: 1 })]]);
    expect(remoteMode(deck, RING_MS - 1)).toBe('ringing');
    expect(remoteMode(deck, RING_MS)).toBe('idle');
    expect(remoteDeadline(deck, 100)).toBe(RING_MS - 100);
    const welcome = nextRemoteDeck(deck, frame('text', { token: 'Station Nine.', last: false }), 5);
    expect(remoteMode(welcome, 100)).toBe('ringing');
    expect(remoteMode(welcome, RING_MS)).toBe('speaking');
    const click = nextRemoteDeck(IDLE_DECK, frame('play', { source: '/audio/patch_click.wav' }), 0);
    expect(remoteMode(click, 10)).toBe('idle');
    expect(click.live).toBe(true);
  });

  it('runs while Twilio streams tokens and for a tail after last:true', () => {
    let deck = feed([[0, frame('text', { token: 'Station ', last: false })]]);
    expect(remoteMode(deck, 2000)).toBe('speaking');
    deck = nextRemoteDeck(deck, frame('text', { token: 'Nine.', last: false }), 2000);
    deck = nextRemoteDeck(deck, frame('text', { token: '', last: true }), 2500);
    expect(remoteMode(deck, 2500 + SPEECH_TAIL_MS - 1)).toBe('speaking');
    expect(remoteMode(deck, 2500 + SPEECH_TAIL_MS)).toBe('idle');
    expect(remoteDeadline(deck, 2500 + SPEECH_TAIL_MS)).toBeNull();
  });

  it('keeps running until Twilio has voiced a long reply that streamed in quickly', () => {
    const line = 'x'.repeat(CHARS_PER_SECOND * 4);
    const deck = feed([[0, frame('text', { token: line, last: false })], [200, frame('text', { token: '', last: true })]]);
    expect(remoteMode(deck, 4000 + SPEECH_TAIL_MS - 1)).toBe('speaking');
    expect(remoteMode(deck, 4000 + SPEECH_TAIL_MS)).toBe('idle');
  });

  it('stops a stalled stream that never sends last:true', () => {
    const deck = feed([[0, frame('text', { token: 'Pier ', last: false })]]);
    expect(remoteMode(deck, STREAM_STALL_MS)).toBe('idle');
  });

  it('cuts in on rollback over a reply in progress, then follows the next reply', () => {
    let deck = feed([[0, frame('text', { token: 'I was at Pier Two', last: false })], [400, rollback]]);
    expect(remoteMode(deck, 401)).toBe('interrupted');
    expect(remoteMode(deck, 400 + CUT_HOLD_MS)).toBe('idle');
    deck = nextRemoteDeck(deck, frame('text', { token: 'You cut me off.', last: false }), 900);
    expect(remoteMode(deck, 901)).toBe('interrupted');
    expect(remoteMode(deck, 400 + CUT_HOLD_MS)).toBe('speaking');
  });

  it('ignores inbound frames and resets when the call ends', () => {
    const speaking = feed([[0, frame('text', { token: 'Hello', last: false })]]);
    expect(nextRemoteDeck(speaking, frame('dtmf', { digit: '2' }, 'inbound'), 10)).toBe(speaking);
    const ended = { type: 'state', sessionId: 'x', snapshot: { active: false } as Snapshot } as ConsoleMessage;
    expect(nextRemoteDeck(speaking, ended, 10)).toEqual(IDLE_DECK);
    const active = { type: 'state', sessionId: 'x', snapshot: { active: true } as Snapshot } as ConsoleMessage;
    expect(nextRemoteDeck(speaking, active, 10)).toBe(speaking);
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

  it('numbers one callout per clue, 01 to 07, in story order', () => {
    expect(Object.keys(CALLOUTS)).toEqual(Object.keys(CHART_PLOTS));
    expect(Object.values(CALLOUTS).map((callout) => callout.n)).toEqual(['01', '02', '03', '04', '05', '06', '07']);
  });

  it('keeps every callout label on the sheet and clear of every other label', () => {
    const boxes = [
      ...Object.entries(CALLOUTS).map(([id, callout]) => [id, labelBox(callout)] as const),
      ...Object.entries(FIXED_LABELS),
    ];
    for (const [id, box] of boxes) {
      expect(box.x0, id).toBeGreaterThanOrEqual(2);
      expect(box.y0, id).toBeGreaterThanOrEqual(2);
      expect(box.x1, id).toBeLessThanOrEqual(CHART_WIDTH - 2);
      expect(box.y1, id).toBeLessThanOrEqual(CHART_HEIGHT - 2);
    }
    for (let i = 0; i < boxes.length; i += 1) {
      for (let j = i + 1; j < boxes.length; j += 1) {
        expect(overlaps(boxes[i][1], boxes[j][1]), `${boxes[i][0]} vs ${boxes[j][0]}`).toBe(false);
      }
    }
  });

  it('stamps teleprinter entries in UTC', () => {
    expect(utcStamp(0)).toBe('00:00:00Z');
    expect(utcStamp(76_440)).toBe('21:14:00Z');
  });
});

describe('guided replay', () => {
  it('only runs for ?demo=1', () => {
    expect(isDemo('?demo=1')).toBe(true);
    expect(isDemo('?x=2&demo=1')).toBe(true);
    for (const search of ['', '?demo=0', '?demo=true', '?demos=1']) expect(isDemo(search)).toBe(false);
  });

  it('uses a fresh, valid, unstored session so it never touches the visitor case', () => {
    const id = demoSessionId();
    expect(id).toMatch(/^demo-[a-f0-9]{8}$/);
    expect(isValidSessionId(id)).toBe(true);
    expect(demoSessionId()).not.toBe(id);
  });

  it('walks all four extensions and dials the vault code', () => {
    // Standby, one beat per extension, with Viktor's weak accusation and his cross-examination apart.
    expect(BEATS).toHaveLength(6);
    expect(DEMO_LINES.pin.join('')).toBe('7419');
    expect(DEMO_LINES.cable).toMatch(/^Bonjour/);
    // Viktor's alibi at 15 characters a second: the cut lands after the hour, so the alibi is on record.
    const alibi = 'Harbor Engineering, Lind speaking. Make it quick. I was at Pier Two until twenty-one thirty, checking the winch relays,';
    expect(spokenPrefix(alibi, (VIKTOR_CUT_MS / 1000) * CHARS_PER_SECOND)).toMatch(/until twenty-one thirty, checking$/);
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
