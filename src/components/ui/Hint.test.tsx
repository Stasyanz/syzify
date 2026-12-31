// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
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
    expect(hint.classList.contains("hint-over")).toBe(false);
  });

  it("is laid over a panel that scrolls, when told it stands in one", () => {
    render(<Hint text="Connects first" over />);
    const hint = screen.getByRole("note");
    // The popup that is no part of the panel's content is the stylesheet's `.hint-over`.
    expect(hint.className).toBe("hint hint-over");
    // It is put where the icon is in the window as it opens, by the pointer or by the keyboard: the panel may
    // have been scrolled since, and the stylesheet alone would not know.
    const at = { left: 412.5, top: 300 };
    hint.getBoundingClientRect = () => at as DOMRect;
    const placed = () => [hint.style.getPropertyValue("--tip-x"), hint.style.getPropertyValue("--tip-y")];
    expect(placed()).toEqual(["", ""]);
    fireEvent.mouseEnter(hint);
    expect(placed()).toEqual(["412.5px", "300px"]);
    at.top = 180;
    fireEvent.focus(hint);
    expect(placed()).toEqual(["412.5px", "180px"]);
    // With the focus it follows whatever scrolls (WebKit scrolls the panel to the icon after the focus is
    // given), a panel inside the page as well; without the focus it follows nothing.
    const panel = hint.parentElement!;
    at.top = 121;
    fireEvent.scroll(panel);
    expect(placed()).toEqual(["412.5px", "121px"]);
    at.left = 400;
    fireEvent.scroll(document);
    expect(placed()).toEqual(["400px", "121px"]);
    fireEvent.blur(hint);
    at.top = 50;
    fireEvent.scroll(panel);
    expect(placed()).toEqual(["400px", "121px"]);
  });

  it("stops following when it is taken off the page with the focus on it", () => {
    const { unmount } = render(<Hint text="Connects first" over />);
    const hint = screen.getByRole("note");
    const where = vi.fn(() => ({ left: 1, top: 2 }) as DOMRect);
    hint.getBoundingClientRect = where;
    fireEvent.focus(hint);
    expect(where).toHaveBeenCalledTimes(1);
    const removed = vi.spyOn(document, "removeEventListener");
    unmount();
    expect(removed).not.toHaveBeenCalledWith("scroll", expect.any(Function), true);
    // No blur came: the next thing scrolled finds it gone, and it listens no more.
    fireEvent.scroll(document);
    expect(removed).toHaveBeenCalledWith("scroll", expect.any(Function), true);
    expect(where).toHaveBeenCalledTimes(1);
    removed.mockRestore();
  });

  it("is left to the stylesheet where nothing scrolls around it", () => {
    render(<Hint text="Units" />);
    const hint = screen.getByRole("note");
    hint.getBoundingClientRect = () => ({ left: 5, top: 6 }) as DOMRect;
    fireEvent.mouseEnter(hint);
    fireEvent.focus(hint);
    expect(hint.getAttribute("style")).toBeNull();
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
