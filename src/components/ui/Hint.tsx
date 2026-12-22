import { Info } from "lucide-react";

interface HintProps {
  /** What the popup says. */
  text: string;
}

/**
 * An explanation kept out of the way: a small "i" beside a label, its text
 * in a popup on hover or keyboard focus. For words that explain a setting;
 * what a setting's state is, a warning, or a line with a link stays on the
 * page.
 */
export function Hint({ text }: HintProps) {
  return (
    <span
      className="hint"
      tabIndex={0}
      role="note"
      aria-label={text}
      data-tip={text}
      // A click does not leave the focus here: the popup of a focused hint
      // comes back at the next key pressed, and in a ride the keys shift
      // gears. Tab still reaches it, and Esc lets it go.
      onMouseDown={(e) => e.preventDefault()}
      onKeyDown={(e) => {
        if (e.key === "Escape") e.currentTarget.blur();
      }}
    >
      <Info size={13} aria-hidden="true" />
    </span>
  );
}
