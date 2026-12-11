// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import { readStoredGears, useGearsStore } from "./gearsStore";

beforeEach(() => localStorage.clear());

describe("gearsStore", () => {
  it("keeps the rider's choice across rides", () => {
    expect(readStoredGears()).toBe(false);
    useGearsStore.getState().setOn(true);
    expect(localStorage.getItem("syzify-virtual-gears")).toBe("on");
    expect(readStoredGears()).toBe(true);
    useGearsStore.getState().setOn(false);
    expect(localStorage.getItem("syzify-virtual-gears")).toBe("off");
    expect(readStoredGears()).toBe(false);
    // Anything else stored is off.
    localStorage.setItem("syzify-virtual-gears", "yes");
    expect(readStoredGears()).toBe(false);
  });
});
