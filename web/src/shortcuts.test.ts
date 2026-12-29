import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { playDtmf, resetFoley, setFoleyMuted } from './audio';
import { caseRef } from './caseBrief';
import { OperatorKeycard } from './components/OperatorKeycard';
import { patchDigits } from './components/SwitchboardPanel';
import { RelayClient, simulatorId } from './relayClient';
import {
  SHORTCUT_LEGEND, releaseAfterClick, routeShortcut, type DeckState, type KeyPress,
} from './shortcuts';
import type { Extension } from './types';

const sources = import.meta.glob(['./audio.ts'], { query: '?raw', import: 'default', eager: true }) as
  Record<string, string>;

const DECK: DeckState = { inCall: true, extension: '0', canCutIn: true, modal: false };
const route = (key: string, deck: Partial<DeckState> = {}, press: Partial<KeyPress> = {}) =>
  routeShortcut({ key, ...press }, { ...DECK, ...deck });
const KEYS = ['0', '1', '2', '3', 'i', 'I', 'm', 'M', '?'];

/** A focused element, as far as the router looks: whether it matches the router's selector list. */
const focused = (part: string) => ({
  closest: (selector: string) => (selector.split(', ').some((item) => item.startsWith(part)) ? {} : null),
});

afterEach(() => {
  resetFoley();
  vi.unstubAllGlobals();
});

describe('patch keys', () => {
  it('sends the same digits a click on the jack sends, from any extension', () => {
    for (const from of ['0', '1', '2', '3'] as Extension[]) {
      for (const to of ['0', '1', '2', '3'] as Extension[]) {
        expect(route(to, { extension: from })).toEqual({ type: 'patch', extension: to, digits: patchDigits(from, to) });
      }
    }
  });

  it('clears the buffer and leaves the vault before patching elsewhere', () => {
    expect(route('1', { extension: '3' })).toMatchObject({ digits: ['*', '#', '1'] });
    expect(route('2', { extension: '0' })).toMatchObject({ digits: ['2'] });
  });

  it('does nothing with the handset down, and ignores the other digits', () => {
    for (const key of ['0', '1', '2', '3']) expect(route(key, { inCall: false })).toBeNull();
    for (const key of ['4', '7', '9', '*', '#', 'a', 'Enter', ' ', '10']) expect(route(key), key).toBeNull();
  });
});

describe('cut in, mute and keycard keys', () => {
  it('fires CUT IN only while it is armed', () => {
    expect(route('i')).toEqual({ type: 'cutIn' });
    expect(route('I', {}, { key: 'I' })).toEqual({ type: 'cutIn' });
    expect(route('i', { canCutIn: false })).toBeNull();
  });

  it('mutes and shows the keycard with or without a call', () => {
    for (const inCall of [true, false]) {
      expect(route('m', { inCall })).toEqual({ type: 'toggleMute' });
      expect(route('M', { inCall })).toEqual({ type: 'toggleMute' });
      expect(route('?', { inCall })).toEqual({ type: 'toggleKeycard' });
    }
  });

  it('lists only keys the router answers', () => {
    expect(SHORTCUT_LEGEND.map((row) => row.key)).toEqual(['0', '1', '2', '3', 'I', 'M', '?', 'Esc']);
    for (const { key } of SHORTCUT_LEGEND) expect(route(key === 'Esc' ? 'Escape' : key), key).not.toBeNull();
  });
});

describe('keys the router leaves alone', () => {
  it.each(['input', 'textarea', 'select', 'button', '[role="button"]', '[contenteditable]'])(
    'takes nothing while %s has focus',
    (part) => {
      for (const key of KEYS) expect(route(key, {}, { target: focused(part) }), key).toBeNull();
    },
  );

  it('answers a key pressed on the page itself', () => {
    for (const key of KEYS) expect(route(key, {}, { target: focused('body') }), key).not.toBeNull();
    for (const target of [null, undefined, {}]) expect(route('m', {}, { target })).not.toBeNull();
  });

  it.each(['ctrlKey', 'metaKey', 'altKey'] as const)('takes nothing while %s is held, Escape included', (flag) => {
    for (const key of [...KEYS, 'Escape']) expect(route(key, {}, { [flag]: true }), key).toBeNull();
  });

  it('does not repeat a held key', () => {
    for (const key of KEYS) expect(route(key, {}, { repeat: true }), key).toBeNull();
  });

  it('lets Shift through, which `?` and French digit keys need', () => {
    expect(routeShortcut({ key: '?', shiftKey: true } as KeyPress, DECK)).toEqual({ type: 'toggleKeycard' });
    expect(routeShortcut({ key: '2', shiftKey: true } as KeyPress, DECK)).toMatchObject({ extension: '2' });
  });

  it('stands aside for a modal sheet, but Escape still closes it from anywhere', () => {
    for (const key of KEYS) expect(route(key, { modal: true }), key).toBeNull();
    expect(route('Escape', { modal: true }, { target: focused('input') })).toEqual({ type: 'dismiss' });
  });
});

describe('focus after a click', () => {
  const press = (detail: number, hit: boolean, inModal = false) => {
    const blur = vi.fn();
    const button = { blur, closest: () => (inModal ? {} : null) };
    releaseAfterClick({ detail, target: { closest: () => (hit ? button : null) } });
    return blur.mock.calls.length;
  };

  it('frees a key clicked with a pointer, and keeps keyboard focus where it is', () => {
    expect(press(1, true)).toBe(1);
    expect(press(0, true)).toBe(0);
    expect(press(1, false)).toBe(0);
    expect(press(1, true, true)).toBe(0);
    expect(() => releaseAfterClick({ detail: 1, target: null })).not.toThrow();
  });
});

describe('sound mute', () => {
  it('runs every console sound through one bus that M closes, even mid-sound', () => {
    class Param {
      value = 1;
      setValueAtTime() {}
      linearRampToValueAtTime() {}
    }
    class Node {
      gain = new Param();
      frequency = new Param();
      outputs: unknown[] = [];
      connect(to: unknown) {
        this.outputs.push(to);
        return to;
      }
      start() {}
      stop() {}
    }
    const gains: Node[] = [];
    const speakers = {};
    vi.stubGlobal('AudioContext', class {
      state = 'running';
      currentTime = 0;
      destination = speakers;
      createGain() {
        gains.push(new Node());
        return gains.at(-1);
      }
      createOscillator() {
        return new Node();
      }
    });
    playDtmf('1');
    const [tone, bus] = gains;
    expect(tone.outputs).toEqual([bus]);
    expect(bus.outputs).toEqual([speakers]);
    expect(bus.gain.value).toBe(1);
    setFoleyMuted(true);
    expect(bus.gain.value).toBe(0);
    playDtmf('2');
    expect(bus.gain.value).toBe(0);
    setFoleyMuted(false);
    expect(bus.gain.value).toBe(1);
    // Cues and foley use the same bus: only the bus itself reaches the speakers.
    expect(sources['./audio.ts'].match(/ctx\.destination/g)).toHaveLength(1);
  });
});

describe('operator keycard', () => {
  const card = (muted: boolean) =>
    renderToStaticMarkup(createElement(OperatorKeycard, { muted, onClose: () => undefined }));

  it('is a labelled dialog that lists every key and gives nothing away', () => {
    const html = card(false);
    expect(html).toContain('role="dialog"');
    expect(html.match(/<kbd>/g)).toHaveLength(SHORTCUT_LEGEND.length);
    expect(html).toContain('OPERATOR KEYCARD');
    expect(html).not.toMatch(/7419|7-4-1-9|21:22|Lind/);
  });

  it('shows whether the sound is muted', () => {
    expect(card(false)).toContain('now on');
    expect(card(true)).toContain('now muted');
  });
});

describe('simulator socket', () => {
  it('dials /ws/sim and names only SIM- ids', () => {
    const sent: string[] = [];
    let socket: { url: string; onopen?: () => void } | undefined;
    vi.stubGlobal('location', { protocol: 'https:', host: 'station.example' });
    vi.stubGlobal('WebSocket', class {
      static OPEN = 1;
      readyState = 1;
      onopen?: () => void;
      constructor(public url: string) {
        socket = this;
      }
      send(data: string) {
        sent.push(data);
      }
    });
    new RelayClient('station9-1a2b3c4d', { frame: () => undefined, close: () => undefined });
    socket!.onopen!();
    expect(socket!.url).toBe('wss://station.example/ws/sim');
    const setup = JSON.parse(sent[0]);
    expect(setup.callSid).toMatch(/^SIM-[A-Za-z0-9-]+$/);
    expect(setup.customParameters).toEqual({ sessionId: 'SIM-station9-1a2b3c4d' });
    expect(simulatorId('SIM-station9-1a2b3c4d')).toBe('SIM-station9-1a2b3c4d');
  });

  it('names a case the way the wire log export does', async () => {
    // tests/test_switchboard.py holds the server to the same value.
    await expect(caseRef('a'.repeat(64))).resolves.toBe('case-49d5df266eef');
    // Plain HTTP from another host has no SubtleCrypto.
    await expect(caseRef('a'.repeat(64), null)).resolves.toBe('case-unfiled');
  });
});
