// @vitest-environment happy-dom
import { describe, it, expect, afterEach, vi } from "vitest";
import { clickOnSelection, initContextMenuGuard, keepsNativeMenu } from "./contextMenu";

function el(html: string): Element {
  const host = document.createElement("div");
  host.innerHTML = html;
  document.body.appendChild(host);
  return host.firstElementChild as Element;
}

/** A real right-click dispatched on `target`: whether the menu was prevented. */
function rightClick(target: Element, x = 0, y = 0): boolean {
  const e = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y });
  target.dispatchEvent(e);
  return e.defaultPrevented;
}

let remove: () => void = () => {};
afterEach(() => {
  remove();
  remove = () => {};
  document.body.innerHTML = "";
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("keepsNativeMenu", () => {
  it("keeps it in fields one types into, and on selected text", () => {
    for (const html of [
      "<input>",
      "<input type='text'>",
      "<input type='SEARCH'>",
      "<input type='email'>",
      "<input type='url'>",
      "<input type='tel'>",
      "<input type='password'>",
      "<input type='number'>",
      "<input type='made-up'>",
      "<textarea></textarea>",
    ]) {
      expect(keepsNativeMenu(el(html), false), html).toBe(true);
    }
    expect(keepsNativeMenu(el("<p>plain</p>"), true)).toBe(true);
  });

  it("follows what is editable, not how it is spelt", () => {
    const editable = el("<div contenteditable='true'><b>x</b></div>");
    Object.defineProperty(editable.firstElementChild, "isContentEditable", { value: true });
    expect(keepsNativeMenu(editable.firstElementChild, false)).toBe(true);
    const off = el("<div contenteditable='FALSE'></div>");
    Object.defineProperty(off, "isContentEditable", { value: false });
    expect(keepsNativeMenu(off, false)).toBe(false);
  });

  it("drops it everywhere else, links included even when selected", () => {
    for (const html of ["<p>plain</p>", "<button>Save</button>", "<input type='checkbox'>", "<input type='range'>", "<input type='date'>"]) {
      expect(keepsNativeMenu(el(html), false), html).toBe(false);
    }
    expect(keepsNativeMenu(el("<a href='https://osm.org'>OSM</a>"), true), "Open Link would leave the app").toBe(false);
    expect(keepsNativeMenu(el("<a>no href</a>"), true), "an anchor without a link is text").toBe(true);
    expect(keepsNativeMenu(null, true), "no element").toBe(false);
  });
});

describe("clickOnSelection", () => {
  const at = (x: number, y: number) => new MouseEvent("contextmenu", { clientX: x, clientY: y });
  const selection = (text: string, rects: { left: number; right: number; top: number; bottom: number }[]) =>
    ({
      isCollapsed: text === "",
      toString: () => text,
      rangeCount: 1,
      getRangeAt: () => ({ getClientRects: () => rects }),
    }) as unknown as Selection;
  const box = { left: 10, right: 100, top: 20, bottom: 40 };

  it("is the point inside the selected text", () => {
    expect(clickOnSelection(at(50, 30), selection("words", [box]))).toBe(true);
    expect(clickOnSelection(at(10, 20), selection("words", [box])), "an edge counts").toBe(true);
    expect(clickOnSelection(at(100, 40), selection("words", [box])), "the far edge too").toBe(true);
  });

  it("is not a point beside it, nor a selection of nothing", () => {
    expect(clickOnSelection(at(150, 30), selection("words", [box])), "right of it").toBe(false);
    expect(clickOnSelection(at(5, 30), selection("words", [box])), "left of it").toBe(false);
    expect(clickOnSelection(at(50, 10), selection("words", [box])), "above it").toBe(false);
    expect(clickOnSelection(at(50, 50), selection("words", [box])), "below it").toBe(false);
    expect(clickOnSelection(at(50, 30), selection("", [box])), "collapsed").toBe(false);
    expect(clickOnSelection(at(50, 30), selection("   ", [box])), "blank").toBe(false);
    expect(clickOnSelection(at(50, 30), null)).toBe(false);
  });

  it("reads the window's selection by default", () => {
    vi.spyOn(window, "getSelection").mockReturnValue(selection("words", [box]));
    expect(clickOnSelection(at(50, 30))).toBe(true);
  });
});

describe("initContextMenuGuard", () => {
  it("prevents the menu on plain UI, keeps it on text, through the real DOM", () => {
    remove = initContextMenuGuard(true, () => false);
    expect(rightClick(el("<div><span>chart</span></div>").firstElementChild as Element)).toBe(true);
    expect(rightClick(el("<input type='text'>"))).toBe(false);
    expect(rightClick(el("<a href='https://osm.org'>OSM</a>"))).toBe(true);
  });

  it("is before anything that stops the event, and leaves the app's own menus their event", () => {
    remove = initContextMenuGuard(true, () => false);
    // A Leaflet control or popup: stops the event on its way up.
    const control = el("<div class='leaflet-control'><a href='#'>+</a></div>");
    control.addEventListener("contextmenu", (e) => e.stopPropagation());
    expect(rightClick(control.firstElementChild as Element)).toBe(true);
    // A chart's save-segment popover: its own handler still runs.
    const chart = el("<div class='u-over'></div>");
    let opened = 0;
    chart.addEventListener("contextmenu", () => opened++);
    expect(rightClick(chart)).toBe(true);
    expect(opened).toBe(1);
  });

  it("keeps the menu when the click is on the selection, and asks per click", () => {
    const onSelection = vi.fn((e: MouseEvent) => e.clientX > 100);
    remove = initContextMenuGuard(true, onSelection);
    const p = el("<p>words</p>");
    expect(rightClick(p, 50)).toBe(true);
    expect(rightClick(p, 150)).toBe(false);
    expect(onSelection).toHaveBeenCalledTimes(2);
  });

  it("reads the window's selection by default", () => {
    const words = { left: 10, right: 100, top: 20, bottom: 40 };
    const selected = { isCollapsed: false, toString: () => "words", rangeCount: 1, getRangeAt: () => ({ getClientRects: () => [words] }) };
    const read = vi.spyOn(window, "getSelection").mockReturnValue(selected as unknown as Selection);
    remove = initContextMenuGuard(true);
    const p = el("<p>words</p>");
    expect(rightClick(p, 50, 30), "on the selected words: copy stays").toBe(false);
    expect(rightClick(p, 150, 30), "beside them").toBe(true);
    read.mockReturnValue(null);
    expect(rightClick(p, 50, 30), "no selection at all").toBe(true);
  });

  it("is on in a build and off in development, and can be removed", () => {
    vi.stubEnv("DEV", true);
    initContextMenuGuard()();
    expect(rightClick(el("<p>x</p>")), "development keeps Inspect Element").toBe(false);
    vi.stubEnv("DEV", false);
    remove = initContextMenuGuard(undefined, () => false);
    expect(rightClick(el("<p>x</p>"))).toBe(true);
    remove();
    remove = () => {};
    expect(rightClick(el("<p>x</p>")), "removed").toBe(false);
  });
});
