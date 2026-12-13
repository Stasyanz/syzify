// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, renderHook } from "@testing-library/react";
import { usePauseKey } from "./usePauseKey";

const toggle = vi.fn();
const space = (target: Element) => fireEvent.keyDown(target, { key: " ", code: "Space" });

beforeEach(() => toggle.mockClear());
afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
});

it("takes Space from a slider, which has no use for it, but from no other field", () => {
  document.body.innerHTML = '<p><input type="range"><input type="checkbox"><input type="text"></p><div role="dialog"><input type="range"></div>';
  renderHook(() => usePauseKey(toggle));
  const [slider, box, text, inDialog] = document.querySelectorAll("input");
  expect(space(slider)).toBe(false);
  expect(toggle).toHaveBeenCalledTimes(1);
  // An arrow on it is still the slider's.
  expect(fireEvent.keyDown(slider, { key: "ArrowLeft" })).toBe(true);
  for (const field of [box, text, inDialog]) expect(space(field)).toBe(true);
  expect(toggle).toHaveBeenCalledTimes(1);
});

it("takes the focus off a button clicked with the mouse, and off nothing else, while there is a ride", () => {
  document.body.innerHTML = '<button id="a"><span>Lap</span></button><button id="b">Other</button>';
  const [a, b] = document.querySelectorAll("button");
  const click = (target: Element) => fireEvent.click(target, { detail: 1 });
  const { unmount } = renderHook(() => usePauseKey(toggle));
  a.focus();
  click(b);
  expect(document.activeElement, "the focus was elsewhere").toBe(a);
  click(a.querySelector("span")!);
  expect(document.activeElement).toBe(document.body);
  unmount();
  a.focus();
  click(a);
  expect(document.activeElement).toBe(a);
  expect(space(document.body)).toBe(true);
  expect(toggle).not.toHaveBeenCalled();
});
