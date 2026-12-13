// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { isLetterKey, shiftForKey, type GearKey } from "./gearKeys";

const press = (key: string, over: Partial<GearKey> = {}): number =>
  shiftForKey({
    key,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    repeat: false,
    defaultPrevented: false,
    isComposing: false,
    target: document.body,
    ...over,
  });

describe("isLetterKey", () => {
  it("goes by the keyboard's label, and by the place where it has no Latin letters", () => {
    expect(isLetterKey({ key: "z", code: "KeyZ" }, "z")).toBe(true);
    expect(isLetterKey({ key: "Z", code: "KeyZ" }, "z")).toBe(true);
    // A German keyboard: Z and Y change places. A French one: M is elsewhere.
    expect(isLetterKey({ key: "z", code: "KeyY" }, "z")).toBe(true);
    expect(isLetterKey({ key: "y", code: "KeyZ" }, "z")).toBe(false);
    expect(isLetterKey({ key: "m", code: "Semicolon" }, "m")).toBe(true);
    // A Russian one.
    expect(isLetterKey({ key: "я", code: "KeyZ" }, "z")).toBe(true);
    expect(isLetterKey({ key: "я", code: "KeyZ" }, "m")).toBe(false);
  });
});

describe("shiftForKey", () => {
  it("shifts harder on →, Page Up, + and =, easier on ←, Page Down, − and _; ↑ ↓ are not gears (they zoom the 3D view)", () => {
    for (const key of ["ArrowRight", "PageUp", "+", "="]) expect(press(key), key).toBe(1);
    for (const key of ["ArrowLeft", "PageDown", "-", "_"]) expect(press(key), key).toBe(-1);
    for (const key of ["ArrowUp", "ArrowDown"]) expect(press(key), key).toBe(0);
    for (const key of ["Escape", "Enter", " ", "a"]) expect(press(key), key).toBe(0);
  });

  it("leaves the app's and the system's shortcuts alone", () => {
    expect(press("ArrowRight", { metaKey: true })).toBe(0);
    expect(press("PageDown", { ctrlKey: true })).toBe(0);
    expect(press("+", { altKey: true })).toBe(0);
  });

  it("shifts once for a held key, and not for a key something else took", () => {
    expect(press("ArrowRight", { repeat: true })).toBe(0);
    expect(press("ArrowRight", { defaultPrevented: true })).toBe(0);
    expect(press("-", { isComposing: true })).toBe(0);
  });

  it("leaves keys of a field or a control to it", () => {
    for (const tag of ["input", "textarea", "select"]) {
      expect(press("ArrowRight", { target: document.createElement(tag) }), tag).toBe(0);
    }
    const editable = document.createElement("div");
    editable.contentEditable = "true";
    document.body.appendChild(editable);
    expect(press("ArrowLeft", { target: editable })).toBe(0);
    editable.remove();
    // Inside an editable block too; one that says it is not is no field.
    const block = document.createElement("div");
    block.setAttribute("contenteditable", "");
    const inner = document.createElement("span");
    block.appendChild(inner);
    expect(press("ArrowRight", { target: inner })).toBe(0);
    block.setAttribute("contenteditable", "false");
    expect(press("ArrowRight", { target: inner })).toBe(1);
    // Inside a control that takes its own keys, the item being the target.
    for (const role of ["slider", "listbox", "menu", "dialog", "alertdialog"]) {
      const control = document.createElement("div");
      control.setAttribute("role", role);
      const item = document.createElement("button");
      control.appendChild(item);
      expect(press("ArrowRight", { target: item }), role).toBe(0);
    }
    expect(press("ArrowRight", { target: document.createElement("button") })).toBe(1);
    expect(press("ArrowRight", { target: null })).toBe(1);
    expect(press("ArrowRight", { target: window })).toBe(1);
  });
});
