import type { FocusEvent, SyntheticEvent } from "react";
import { Info } from "lucide-react";

interface HintProps {
  /** What the popup says. */
  text: string;
  /**
   * In a panel that scrolls: the popup is laid over the panel instead of
   * being a part of what it scrolls, which would bring its scrollbars.
   */
  over?: boolean;
}

/**
 * Where the icon is in the window now, for the popup laid over a panel: left
 * to the stylesheet, a fixed popup stands where the icon was before the
 * panel was scrolled.
 */
function put(icon: HTMLElement) {
  const at = icon.getBoundingClientRect();
  icon.style.setProperty("--tip-x", `${at.left}px`);
  icon.style.setProperty("--tip-y", `${at.top}px`);
}

function place(e: SyntheticEvent<HTMLElement>) {
  put(e.currentTarget);
}

/**
 * With the focus, the place is taken anew at whatever scrolls, for as long
 * as the focus stays: Tab has WebKit scroll the panel to the icon after the
 * focus is given, not before, and a panel can be scrolled under a focused
 * hint.
 */
function follow(e: FocusEvent<HTMLElement>) {
  const icon = e.currentTarget;
  put(icon);
  const stop = () => document.removeEventListener("scroll", again, true);
  // Taken off the page with the focus on it, it may be told of no blur.
  function again() {
    if (icon.isConnected) put(icon);
    else stop();
  }
  document.addEventListener("scroll", again, true);
  icon.addEventListener("blur", stop, { once: true });
}

/**
 * An explanation kept out of the way: a small "i" beside a label, its text
 * in a popup on hover or keyboard focus. For words that explain a setting;
 * what a setting's state is, a warning, or a line with a link stays on the
 * page.
 */
export function Hint({ text, over = false }: HintProps) {
  return (
    <span
      className={over ? "hint hint-over" : "hint"}
      tabIndex={0}
      role="note"
      aria-label={text}
      data-tip={text}
      // A click does not leave the focus here: the popup of a focused hint
      // comes back at the next key pressed, and in a ride the keys shift
      // gears. Tab still reaches it, and Esc lets it go.
      onMouseDown={(e) => e.preventDefault()}
      onMouseEnter={over ? place : undefined}
      onFocus={over ? follow : undefined}
      onKeyDown={(e) => {
        if (e.key === "Escape") e.currentTarget.blur();
      }}
    >
      <Info size={13} aria-hidden="true" />
    </span>
  );
}
