/** Session pinning: a console holds its call, and nobody else's call can take it over. */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PinBadge } from './components/PinBadge';
import {
  callLabel, forgetEnded, linkedSession, nextCall, release, shareLink, shouldAttach, type Pin,
} from './livePin';
import type { Station } from './useStation';

const CALL = 'live-3f9a0c1d2e4b5a69';
const OTHER = 'live-77aa0c1d2e4b5a69';
const nobody = new Set<string>();
const pinned: Pin = { id: CALL, source: 'watch' };

describe('attaching to a live call', () => {
  it('takes the first call only when the console is free', () => {
    expect(shouldAttach({ id: CALL, active: true }, null, true, nobody)).toBe(true);
    // Never while pinned, while this browser is on its own call, after letting that call go, or once it ended.
    expect(shouldAttach({ id: OTHER, active: true }, pinned, true, nobody)).toBe(false);
    expect(shouldAttach({ id: CALL, active: true }, null, false, nobody)).toBe(false);
    expect(shouldAttach({ id: CALL, active: true }, null, true, new Set([CALL]))).toBe(false);
    expect(shouldAttach({ id: CALL, active: false }, null, true, nobody)).toBe(false);
  });

  it('after Unpin, waits for a new call, and lets the same caller redial in', () => {
    const released = new Set<string>();
    release(released, pinned, [CALL, OTHER]);
    for (const id of [CALL, OTHER]) expect(shouldAttach({ id, active: true }, null, true, released)).toBe(false);
    forgetEnded(released, { id: OTHER, active: true });
    expect(released.has(OTHER)).toBe(true);
    forgetEnded(released, { id: OTHER, active: false });
    expect(shouldAttach({ id: OTHER, active: true }, null, true, released)).toBe(true);
  });

  it('switches round the calls on the line by hand', () => {
    expect(nextCall([CALL, OTHER], CALL)).toBe(OTHER);
    expect(nextCall([CALL, OTHER], OTHER)).toBe(CALL);
    expect(nextCall([CALL, OTHER], 'gone')).toBe(CALL);
    expect(nextCall([CALL], CALL)).toBeNull();
    expect(nextCall([], null)).toBeNull();
  });
});

describe('shared session links', () => {
  it('reads and writes ?session=', () => {
    expect(linkedSession(`?session=${CALL}`)).toBe(CALL);
    expect(linkedSession('?demo=1&session=station9-1a2b3c4d')).toBe('station9-1a2b3c4d');
    for (const search of ['', '?session=', '?session=live', '?session=a%20b', `?session=${'a'.repeat(129)}`]) {
      expect(linkedSession(search), search).toBeNull();
    }
    expect(shareLink('https://station.example', CALL)).toBe(`https://station.example/?session=${CALL}`);
  });

  it('names a pinned call briefly', () => {
    expect(callLabel(CALL)).toBe('3F9A');
    expect(callLabel('b7'.repeat(32))).toBe('B7B7');
    expect(callLabel('station9-1a2b3c4d')).toBe('station9-1a2b3c4d');
  });
});

describe('pin badge', () => {
  const badge = (station: Partial<Station>) => renderToStaticMarkup(createElement(PinBadge, {
    station: { pin: pinned, liveCalls: [CALL], watch: 'on', snapshot: null, ...station } as Station,
  }));

  it('shows the pinned call with Unpin, and Switch only when another call is live', () => {
    const alone = badge({});
    expect(alone).toContain('Pinned to Call 3F9A');
    expect(alone).toContain('>Unpin<');
    expect(alone).not.toContain('Switch');
    expect(badge({ liveCalls: [CALL, OTHER] })).toContain('Switch (1)');
    expect(badge({ pin: null })).toContain('Watching phone calls');
  });
});
