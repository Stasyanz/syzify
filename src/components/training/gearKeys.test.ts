// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { shiftForKey, type GearKey } from "./gearKeys";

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

describe("shiftForKey", () => {
  it("shifts harder on ↑, Page Up, + and =, easier on ↓, Page Down, − and _", () => {
    for (const key of ["ArrowUp", "PageUp", "+", "="]) expect(press(key), key).toBe(1);
    for (const key of ["ArrowDown", "PageDown", "-", "_"]) expect(press(key), key).toBe(-1);
    for (const key of ["ArrowLeft", "Enter", " ", "a"]) expect(press(key), key).toBe(0);
  });

  it("leaves the app's and the system's shortcuts alone", () => {
    expect(press("ArrowUp", { metaKey: true })).toBe(0);
    expect(press("PageDown", { ctrlKey: true })).toBe(0);
    expect(press("+", { altKey: true })).toBe(0);
  });

  it("shifts once for a held key, and not for a key something else took", () => {
    expect(press("ArrowUp", { repeat: true })).toBe(0);
    expect(press("ArrowUp", { defaultPrevented: true })).toBe(0);
    expect(press("-", { isComposing: true })).toBe(0);
  });

  it("leaves keys of a field or a control to it", () => {
    for (const tag of ["input", "textarea", "select"]) {
      expect(press("ArrowUp", { target: document.createElement(tag) }), tag).toBe(0);
    }
    const editable = document.createElement("div");
    editable.contentEditable = "true";
    document.body.appendChild(editable);
    expect(press("ArrowDown", { target: editable })).toBe(0);
    editable.remove();
    // Inside an editable block too; one that says it is not is no field.
    const block = document.createElement("div");
    block.setAttribute("contenteditable", "");
    const inner = document.createElement("span");
    block.appendChild(inner);
    expect(press("ArrowUp", { target: inner })).toBe(0);
    block.setAttribute("contenteditable", "false");
    expect(press("ArrowUp", { target: inner })).toBe(1);
    // Inside a control that takes its own keys, the item being the target.
    for (const role of ["slider", "listbox", "menu", "dialog", "alertdialog"]) {
      const control = document.createElement("div");
      control.setAttribute("role", role);
      const item = document.createElement("button");
      control.appendChild(item);
      expect(press("ArrowUp", { target: item }), role).toBe(0);
    }
    expect(press("ArrowUp", { target: document.createElement("button") })).toBe(1);
    expect(press("ArrowUp", { target: null })).toBe(1);
    expect(press("ArrowUp", { target: window })).toBe(1);
  });
});
