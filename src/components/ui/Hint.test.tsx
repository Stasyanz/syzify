// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Hint } from "./Hint";

afterEach(cleanup);

describe("Hint", () => {
  it("keeps its words off the page: in the popup, and in its name for a screen reader", () => {
    render(
      <div>
        Units
        <Hint text="Distance, pace and elevation" />
      </div>,
    );
    const hint = screen.getByRole("note", { name: "Distance, pace and elevation" });
    // The popup is the CSS one every `data-tip` has; the words are not text on the page.
    expect(hint.getAttribute("data-tip")).toBe("Distance, pace and elevation");
    expect(screen.queryByText("Distance, pace and elevation")).toBeNull();
    expect(hint.textContent).toBe("");
    // Reachable from the keyboard, where the popup opens on focus.
    expect(hint.tabIndex).toBe(0);
    expect(hint.classList.contains("hint")).toBe(true);
  });

  it("takes no focus from a click, and gives up the one Tab gave it at Esc", () => {
    render(<Hint text="Shift as on the road" />);
    const hint = screen.getByRole("note");
    // fireEvent answers false when the default was prevented.
    expect(fireEvent.mouseDown(hint)).toBe(false);
    hint.focus();
    expect(document.activeElement).toBe(hint);
    fireEvent.keyDown(hint, { key: "ArrowRight" });
    expect(document.activeElement).toBe(hint);
    fireEvent.keyDown(hint, { key: "Escape" });
    expect(document.activeElement).not.toBe(hint);
  });
});
