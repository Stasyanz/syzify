/** Input types where the system menu (cut, copy, paste, spelling) is useful.
 * A date picker's has nothing for the app and goes too. */
const TEXT_INPUTS = new Set(["text", "search", "email", "url", "tel", "password", "number"]);

/** Whether a right-click on `target` keeps the WebView's own menu: in a
 * field one types into, and on the selected text it landed on. Anywhere else
 * the menu has nothing for an app but "Back" and "Reload" — which reloads the
 * whole app in place — and on a link "Open Link", which leaves it (#344). */
export function keepsNativeMenu(target: EventTarget | null | undefined, onSelection: boolean): boolean {
  const el = target instanceof Element ? target : null;
  if (!el) return false;
  const input = el.closest("input");
  if (input) return TEXT_INPUTS.has(input.type);
  if (el.closest("textarea") || (el instanceof HTMLElement && el.isContentEditable)) return true;
  // Before the selection: WebKit selects the link under the cursor itself.
  if (el.closest("a[href]")) return false;
  return onSelection;
}

/** Whether the right-click landed on selected text: the menu is built for
 * the point clicked, so a selection elsewhere in the window does not count. */
export function clickOnSelection(e: MouseEvent, selection: Selection | null = window.getSelection()): boolean {
  if (!selection || selection.isCollapsed || selection.toString().trim() === "") return false;
  for (let i = 0; i < selection.rangeCount; i++) {
    for (const r of Array.from(selection.getRangeAt(i).getClientRects())) {
      if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) return true;
    }
  }
  return false;
}

/** Turn the WebView's default context menu off across the window, but for
 * text. Listens on the window in the capture phase, before any handler can
 * stop the event (Leaflet stops it on its controls and popups); preventing
 * the default there leaves the event to the app's own menus (a chart's
 * save-segment popover, the map's destination menu), which still get it.
 * Off in development, where the menu's "Inspect Element" is the way to the
 * dev tools. Returns what removes it again. */
export function initContextMenuGuard(
  enabled: boolean = !import.meta.env.DEV,
  onSelection: (e: MouseEvent) => boolean = (e) => clickOnSelection(e),
): () => void {
  if (!enabled) return () => {};
  const listener = (e: MouseEvent) => {
    // The innermost target, through a shadow root too.
    if (!keepsNativeMenu(e.composedPath()[0], onSelection(e))) e.preventDefault();
  };
  window.addEventListener("contextmenu", listener, { capture: true });
  return () => window.removeEventListener("contextmenu", listener, { capture: true });
}
