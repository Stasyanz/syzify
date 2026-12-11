/** The keys that shift virtual gears (#384): ↑ / ↓, + / −, and Page Up /
 * Page Down — what a Bluetooth presentation clicker or page turner sends, so
 * a remote on the handlebar shifts without reaching for the laptop. */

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
const OWN_KEYS =
  'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role=slider], [role=listbox], [role=menu], [role=dialog], [role=alertdialog]';

/** The gears `e` shifts by: 1 harder, −1 easier, 0 none. Not a shift: a
 * held key's repeats (it would run through the gears faster than a trainer
 * follows, 2–6 s a shift), keys with a modifier (the app's and the
 * system's shortcuts), keys something else took, and keys of a field or a
 * control that has its own. */
export function shiftForKey(e: GearKey): number {
  if (e.repeat || e.defaultPrevented || e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return 0;
  const el = e.target;
  if (el instanceof Element && el.closest(OWN_KEYS) != null) return 0;
  switch (e.key) {
    case "ArrowUp":
    case "PageUp":
    case "+":
    case "=":
      return 1;
    case "ArrowDown":
    case "PageDown":
    case "-":
    case "_":
      return -1;
    default:
      return 0;
  }
}
