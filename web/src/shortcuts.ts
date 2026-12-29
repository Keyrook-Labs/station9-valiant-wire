/** The keyboard deck: which console action, if any, a key press asks for. */
import { patchDigits } from './components/SwitchboardPanel';
import type { DtmfKey, Extension } from './types';

export type Shortcut =
  | { type: 'patch'; extension: Extension; digits: DtmfKey[] }
  | { type: 'cutIn' }
  | { type: 'toggleMute' }
  | { type: 'toggleKeycard' }
  | { type: 'dismiss' };

/** The parts of a KeyboardEvent the router reads. */
export interface KeyPress {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  repeat?: boolean;
  target?: unknown;
}

/** What the console is doing when the key is pressed. */
export interface DeckState {
  /** This browser is carrying a call. */
  inCall: boolean;
  /** Where the patch cord is now. */
  extension: Extension;
  /** The CUT IN key is armed. */
  canCutIn: boolean;
  /** A modal sheet (inspector, dossier, outbound) is up. */
  modal: boolean;
}

/** Elements that keep their own key presses. */
const OWN_KEYS = 'input, textarea, select, button, [role="button"], [contenteditable]:not([contenteditable="false"])';

function ownsKeys(target: unknown): boolean {
  const element = target as { closest?: (selector: string) => unknown } | null | undefined;
  return Boolean(element?.closest?.(OWN_KEYS));
}

/** The keycard's rows. Every key listed here is one the router answers. */
export const SHORTCUT_LEGEND: { key: string; action: string }[] = [
  { key: '0', action: 'Patch to Maren, night switchboard' },
  { key: '1', action: 'Patch to Moreau, archive (EN/FR)' },
  { key: '2', action: 'Patch to Viktor, harbor engineer' },
  { key: '3', action: 'Patch to the tape vault' },
  { key: 'I', action: 'Cut in, when CUT IN is armed' },
  { key: 'M', action: 'Mute or restore sounds' },
  { key: '?', action: 'Show or hide this card' },
  { key: 'Esc', action: 'Close a card or clear a selection' },
];

/**
 * Null means the key is left to the browser. Nothing is taken from a text field or a focused control,
 * or from a Ctrl, Cmd or Alt combination. Shift passes, since `?` and some layouts' digits need it.
 */
export function routeShortcut(press: KeyPress, deck: DeckState): Shortcut | null {
  if (press.ctrlKey || press.metaKey || press.altKey) return null;
  // Escape only closes things, so it works from any element and over a modal sheet.
  if (press.key === 'Escape') return { type: 'dismiss' };
  if (press.repeat || deck.modal) return null;
  if (ownsKeys(press.target)) return null;
  if (press.key === '?') return { type: 'toggleKeycard' };
  if (press.key === 'm' || press.key === 'M') return { type: 'toggleMute' };
  if (press.key === 'i' || press.key === 'I') return deck.canCutIn ? { type: 'cutIn' } : null;
  if (/^[0-3]$/.test(press.key) && deck.inCall) {
    const extension = press.key as Extension;
    return { type: 'patch', extension, digits: patchDigits(deck.extension, extension) };
  }
  return null;
}

interface Clickable {
  closest?: (selector: string) => Clickable | null;
  blur?: () => void;
}

/**
 * A mouse or touch press leaves no focus on a console key, so the next shortcut is not swallowed by it.
 * Keyboard activation (`detail` 0) keeps focus where the user put it, and so does a modal sheet: the deck
 * is still while one is up, and Tab should carry on from inside it.
 */
export function releaseAfterClick(event: { detail: number; target: unknown }): void {
  if (event.detail === 0) return;
  const key = (event.target as Clickable | null)?.closest?.('button, [role="button"]');
  if (key && !key.closest?.('[aria-modal="true"]')) key.blur?.();
}
