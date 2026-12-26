/** The keys that shift virtual gears (#384): → / ←, ↑ / ↓, + / −, and Page Up
 * / Page Down. Both pairs of arrows and the page keys, for a Bluetooth
 * presentation clicker or page turner sends one of them, which one by its
 * make: a remote on the handlebar shifts without reaching for the laptop. */

/** What a key press asks of the gears. */
export interface GearKey {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  /** A held key's repeats. */
  repeat: boolean;
  /** Something on the page took the key already. */
  defaultPrevented: boolean;
  /** Typing through an input method. */
  isComposing: boolean;
  target: EventTarget | null;
}

/** Where keys are a control's own: the arrows move a slider, a list, a
 * menu; a dialog's keys (a confirmation's too) are the dialog's. */
export const OWN_KEYS =
  'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role=slider], [role=listbox], [role=menu], [role=dialog], [role=alertdialog]';

/** Whether a key press is the ride's to take. Not: keys with a modifier (the
 * app's and the system's shortcuts), keys something else took, and keys of a
 * field or a control that has its own (`target`: where to look for one). */
export function isRideKey(e: GearKey, target: EventTarget | null = e.target): boolean {
  if (e.defaultPrevented || e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return false;
  return !(target instanceof Element && target.closest(OWN_KEYS) != null);
}

/** Whether a key press is the letter `letter`, as the keyboard is labelled;
 * on a layout without Latin letters (Russian's "я" on Z), by the key's place. */
export function isLetterKey(e: { key: string; code: string }, letter: string): boolean {
  return /^[a-z]$/i.test(e.key) ? e.key.toLowerCase() === letter : e.code === `Key${letter.toUpperCase()}`;
}

/** The gears `e` shifts by: 1 harder, −1 easier, 0 none. Not a shift: a
 * held key's repeats (it would run through the gears faster than a trainer
 * follows, 2–6 s a shift), and keys that are not the ride's. */
export function shiftForKey(e: GearKey): number {
  if (e.repeat || !isRideKey(e)) return 0;
  switch (e.key) {
    case "ArrowRight":
    case "ArrowUp":
    case "PageUp":
    case "+":
    case "=":
      return 1;
    case "ArrowLeft":
    case "ArrowDown":
    case "PageDown":
    case "-":
    case "_":
      return -1;
    default:
      return 0;
  }
}
