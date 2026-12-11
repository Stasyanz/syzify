import { describe, expect, it } from "vitest";
import { readStoredGears, useGearsStore } from "./gearsStore";

describe("gearsStore without localStorage (node)", () => {
  it("is off by default and still takes a choice", () => {
    expect(typeof localStorage).toBe("undefined");
    expect(readStoredGears()).toBe(false);
    useGearsStore.getState().setOn(true);
    expect(useGearsStore.getState().on).toBe(true);
    useGearsStore.getState().setOn(false);
    expect(useGearsStore.getState().on).toBe(false);
  });
});
