import { getCurrentWindow } from "@tauri-apps/api/window";

/** The window full screen, or back: best effort, the overlay works either
 * way. macOS's "simple" full screen (#408): the window covers the screen
 * where it is, with no Space of its own, so going in and coming back never
 * takes the keys away (the native one moved the window to another Space,
 * and the web view took no key again until clicked). Elsewhere, the same as
 * full screen. */
export function windowFullscreen(on: boolean) {
  setSimple(on, () => setTimeout(giveFocus, 100));
}

/** At the app's start: a screen reloaded while the ride had the window full
 * screen (the web view does that by itself after a crash) has forgotten it,
 * and the window would stay without its title bar, not to be moved or
 * resized. Nothing happens to a window that was not full screen. */
export function resetWindowFullscreen() {
  setSimple(false, () => {});
}

function setSimple(on: boolean, then: () => void) {
  try {
    void getCurrentWindow().setSimpleFullscreen(on).then(then).catch(() => {});
  } catch {
    // Outside Tauri (tests, a browser): the overlay alone.
  }
}

/** The window takes focus (`core:window:allow-set-focus`), then the page and
 * the full-screen view when it is there. */
function giveFocus() {
  try {
    void getCurrentWindow().setFocus().catch(() => {});
  } catch {
    // Outside Tauri: the page's focus alone.
  }
  window.focus();
  const view = document.querySelector<HTMLElement>("[data-ride-fullscreen]");
  (view ?? document.body).focus({ preventScroll: true });
}
