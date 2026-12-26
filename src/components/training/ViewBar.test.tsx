// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Clock, Leaf } from "lucide-react";
import { useLanguageStore } from "../../lib/i18n";
import { ViewBar, type ViewSetting } from "./ViewBar";

beforeEach(() => act(() => useLanguageStore.getState().setPref("en")));
afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

const set = vi.fn();
/** Three settings, the second set to its second choice. */
const settings = (ids = ["season", "time", "style"]): ViewSetting[] =>
  ids.map((id, i) => ({
    id,
    icon: i === 0 ? Leaf : Clock,
    label: `The ${id}`,
    options: ["one", "two"].map((option) => ({ id: option, label: `${id} ${option}`, on: i === 1 && option === "two" })),
    set: (option: string) => set(id, option),
  }));
const button = (name: string) => screen.getByRole("button", { name });
/** The setting whose choices are shown, by its list's name. */
const shown = () => screen.queryAllByRole("list").map((list) => list.getAttribute("aria-label"));

describe("ViewBar (#551)", () => {
  it("is nothing with no setting and no other view to go to", () => {
    const { container } = render(<ViewBar settings={[]} />);
    expect(container.innerHTML).toBe("");
  });

  it("is the switch to the next view alone where the view has no settings, clear of a map's credits when told", () => {
    const go = vi.fn();
    const { container, rerender } = render(<ViewBar settings={[]} next={{ label: "3D", go }} />);
    expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual(["3D"]);
    // A click does not take the focus: Space stays the ride's pause.
    expect(fireEvent.mouseDown(button("3D"))).toBe(false);
    fireEvent.click(button("3D"));
    expect(go).toHaveBeenCalledTimes(1);
    expect(container.firstElementChild!.className).toContain("bottom-2");
    rerender(<ViewBar settings={[]} next={{ label: "3D", go }} lifted />);
    expect(container.firstElementChild!.className).toContain("bottom-10");
  });

  it("measures itself by the picture it stands on, and lets the presses beside it through to the picture", () => {
    const { container } = render(<ViewBar settings={settings()} />);
    const strip = container.firstElementChild as HTMLElement;
    // A group: a toolbar's arrows would go from button to button, and the arrows here shift the gears.
    expect(screen.queryByRole("toolbar")).toBeNull();
    const bar = screen.getByRole("group", { name: "View settings" });
    // As wide as the picture, a container to measure by, and no press its own; the bar in it takes its presses.
    for (const part of ["@container", "inset-x-0", "pointer-events-none"]) expect(strip.className).toContain(part);
    expect(bar.className).toContain("pointer-events-auto");
    // All of it in the bar's letter, which grows with the picture's width between two ends.
    expect(bar.className).toContain("text-[length:clamp(1rem,1.4cqw,1.875rem)]");
    // In that letter, not in the page's: a button's size, a sign's.
    expect(screen.getByRole("button", { name: "The time" }).className).toContain("h-[2.5em] w-[2.5em]");
    expect(screen.getByRole("button", { name: "The time" }).querySelector("svg")!.getAttribute("class")).toContain("h-[1.25em] w-[1.25em]");
  });

  it("shows a setting's choices over its button, the one that is on marked, and sets the one clicked", () => {
    render(<ViewBar settings={settings()} />);
    expect(screen.getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual(["Previous setting", "The season", "The time", "The style", "Next setting"]);
    expect(shown()).toEqual([]);
    // The tip is the name, until its choices stand where the tip would.
    expect(button("The time").dataset.tip).toBe("The time");
    expect(button("The time").getAttribute("aria-expanded")).toBe("false");
    expect(fireEvent.mouseDown(button("The time"))).toBe(false);
    fireEvent.click(button("The time"));
    expect(shown()).toEqual(["The time"]);
    expect(button("The time").getAttribute("aria-expanded")).toBe("true");
    expect(button("The time").dataset.tip).toBeUndefined();
    expect([button("time one"), button("time two")].map((b) => b.getAttribute("aria-pressed"))).toEqual(["false", "true"]);
    expect(fireEvent.mouseDown(button("time one"))).toBe(false);
    fireEvent.click(button("time one"));
    expect(set.mock.calls).toEqual([["time", "one"]]);
    // Open still: the rider may try another.
    expect(shown()).toEqual(["The time"]);
    // Another's button opens that one in its place; its own closes it.
    fireEvent.click(button("The season"));
    expect(shown()).toEqual(["The season"]);
    fireEvent.click(button("The season"));
    expect(shown()).toEqual([]);
  });

  it("goes to the setting before and after by the arrows, round the row, from the first with none open", () => {
    render(<ViewBar settings={settings()} />);
    expect(fireEvent.mouseDown(button("Next setting"))).toBe(false);
    expect(fireEvent.mouseDown(button("Previous setting"))).toBe(false);
    fireEvent.click(button("Next setting"));
    expect(shown()).toEqual(["The season"]);
    fireEvent.click(button("Next setting"));
    fireEvent.click(button("Next setting"));
    expect(shown()).toEqual(["The style"]);
    fireEvent.click(button("Next setting"));
    expect(shown()).toEqual(["The season"]);
    fireEvent.click(button("Previous setting"));
    expect(shown()).toEqual(["The style"]);
    fireEvent.click(button("Previous setting"));
    expect(shown()).toEqual(["The time"]);
    // With none open, the one before the first is the last.
    fireEvent.click(button("The time"));
    fireEvent.click(button("Previous setting"));
    expect(shown()).toEqual(["The style"]);
  });

  it("closes what is open at a press anywhere beside the bar, and not at one on it", () => {
    render(
      <div>
        <p data-testid="road">the road</p>
        <ViewBar settings={settings()} />
      </div>,
    );
    fireEvent.click(button("The time"));
    fireEvent.pointerDown(button("time one"));
    fireEvent.pointerDown(button("Next setting"));
    expect(shown()).toEqual(["The time"]);
    fireEvent.pointerDown(screen.getByTestId("road"));
    expect(shown()).toEqual([]);
    // Heard on the way down: a map that keeps its presses to itself closes it too.
    fireEvent.click(button("The style"));
    const map = screen.getByTestId("road");
    map.addEventListener("pointerdown", (e) => e.stopPropagation());
    fireEvent.pointerDown(map);
    expect(shown()).toEqual([]);
    // With nothing open no press is listened for.
    const heard = vi.spyOn(window, "addEventListener");
    fireEvent.pointerDown(map);
    expect(heard).not.toHaveBeenCalled();
    heard.mockRestore();
  });

  it("closes what is open at Esc, which is then the bar's own and no one else's; with nothing open Esc is not its key", () => {
    render(<ViewBar settings={settings()} />);
    // Nothing open: Esc goes by, to leave the full screen.
    expect(fireEvent.keyDown(document.body, { key: "Escape" })).toBe(true);
    fireEvent.click(button("The time"));
    // Another key is not the bar's.
    expect(fireEvent.keyDown(document.body, { key: "a" })).toBe(true);
    expect(shown()).toEqual(["The time"]);
    // Taken on the way down, before the full screen hears it.
    const heard: boolean[] = [];
    const later = (e: KeyboardEvent) => void heard.push(e.defaultPrevented);
    document.body.addEventListener("keydown", later);
    expect(fireEvent.keyDown(document.body, { key: "Escape" })).toBe(false);
    expect(heard).toEqual([true]);
    expect(shown()).toEqual([]);
    expect(fireEvent.keyDown(document.body, { key: "Escape" })).toBe(true);
    document.body.removeEventListener("keydown", later);
  });

  it("closes what is open by itself, some seconds after the last touch", () => {
    vi.useFakeTimers();
    render(<ViewBar settings={settings()} />);
    fireEvent.click(button("The time"));
    act(() => void vi.advanceTimersByTime(7_900));
    expect(shown()).toEqual(["The time"]);
    // A choice made, an arrow: the count starts again.
    fireEvent.click(button("time two"));
    act(() => void vi.advanceTimersByTime(7_900));
    expect(shown()).toEqual(["The time"]);
    fireEvent.click(button("Next setting"));
    act(() => void vi.advanceTimersByTime(7_900));
    expect(shown()).toEqual(["The style"]);
    act(() => void vi.advanceTimersByTime(200));
    expect(shown()).toEqual([]);
  });

  it("shows nothing of a setting the view has no more, and goes on from the first", () => {
    const { rerender } = render(<ViewBar settings={settings()} />);
    fireEvent.click(button("The style"));
    rerender(<ViewBar settings={settings(["season", "time"])} />);
    expect(shown()).toEqual([]);
    // Back with the view, it is not open again: the rider left it.
    rerender(<ViewBar settings={settings()} />);
    expect(shown()).toEqual([]);
    fireEvent.click(button("Next setting"));
    expect(shown()).toEqual(["The season"]);
    // Nor through a view with no settings at all, the switch alone or nothing.
    fireEvent.click(button("The style"));
    rerender(<ViewBar settings={[]} next={{ label: "3D", go: () => {} }} />);
    rerender(<ViewBar settings={[]} />);
    rerender(<ViewBar settings={settings()} />);
    expect(shown()).toEqual([]);
  });
});
