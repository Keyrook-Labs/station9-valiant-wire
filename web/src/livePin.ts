/** Which call the console is showing, when it is not this browser's own case. */

export interface Pin {
  id: string;
  /** How it was pinned: a shared `?session=` link, the live watch, or an outbound callback. */
  source: 'link' | 'watch' | 'outbound';
}

/** The read-only ids the server gives phone calls on the public feed. */
export const VIEW_PREFIX = 'live-';

/** The `?session=` id of a shared link, or null when there is none or it cannot be a session. */
export function linkedSession(search: string): string | null {
  const id = new URLSearchParams(search).get('session');
  return id && /^[A-Za-z0-9_+-]{1,128}$/.test(id) && id !== 'live' ? id : null;
}

/** A short name for a pinned case: `3F9A` for a phone call, the id itself for a browser session. */
export function callLabel(id: string): string {
  if (id.startsWith(VIEW_PREFIX)) return id.slice(VIEW_PREFIX.length, VIEW_PREFIX.length + 4).toUpperCase();
  return /^[a-f0-9]{64}$/.test(id) ? id.slice(0, 4).toUpperCase() : id.slice(0, 24);
}

/** A link that opens the console pinned to `id`. */
export function shareLink(origin: string, id: string): string {
  return `${origin}/?session=${encodeURIComponent(id)}`;
}

/**
 * Whether a call announced on the live feed should take the console. Only when nothing is pinned, this
 * browser is not on a call of its own, and the viewer has not already let that call go.
 */
export function shouldAttach(
  call: { id: string; active: boolean }, pin: Pin | null, idle: boolean, released: ReadonlySet<string>,
): boolean {
  return call.active && pin === null && idle && !released.has(call.id);
}

/**
 * Keeps `released` in step with the line. Letting go of the pinned call releases every call then on the line,
 * so the watch waits for a new one, and a call that ends is forgotten so the same caller's redial attaches.
 */
export function release(released: Set<string>, pin: Pin, onTheLine: readonly string[]): void {
  for (const id of [pin.id, ...onTheLine]) released.add(id);
}

export function forgetEnded(released: Set<string>, call: { id: string; active: boolean }): void {
  if (!call.active) released.delete(call.id);
}

/** The live call after `current`, wrapping round, or null when there is no other. */
export function nextCall(calls: readonly string[], current: string | null): string | null {
  const others = calls.filter((id) => id !== current);
  if (!others.length) return null;
  const after = current === null ? -1 : calls.indexOf(current);
  return calls.slice(after + 1).find((id) => id !== current) ?? others[0];
}
