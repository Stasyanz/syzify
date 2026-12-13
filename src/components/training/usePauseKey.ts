import { useEffect } from "react";
import { useConfirmStore } from "../../stores/confirmStore";
import { isRideKey } from "./gearKeys";

/** Space pauses the ride and rides on again, in the panel and full screen
 * alike. `toggle` null: there is no ride to pause.
 *
 * Space presses the button that has the focus, so one the rider went to by
 * Tab keeps it. A button clicked with the mouse does not: Windows and Linux
 * leave the focus on it (macOS does not), and Space would take another lap.
 * A slider has no use for Space, so the difficulty's does not keep it. */
export function usePauseKey(toggle: (() => void) | null) {
  useEffect(() => {
    if (!toggle) return;
    const onKey = (e: KeyboardEvent) => {
      const { target } = e;
      const slider = target instanceof HTMLInputElement && target.type === "range";
      if (e.key !== " " || !isRideKey(e, slider ? target.parentElement : target) || useConfirmStore.getState().pending) return;
      if (target instanceof Element && target.closest("button")) return;
      // Space would scroll the page, a held one too; it pauses once.
      e.preventDefault();
      if (!e.repeat) toggle();
    };
    // `detail`: 0 for a click made with the keyboard.
    const onClick = (e: MouseEvent) => {
      const { activeElement } = document;
      if (e.detail > 0 && activeElement instanceof HTMLButtonElement && activeElement.contains(e.target as Node)) activeElement.blur();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("click", onClick);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("click", onClick);
    };
  }, [toggle]);
}
