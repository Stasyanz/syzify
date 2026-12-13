// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const win = vi.hoisted(() => ({ setSimpleFullscreen: vi.fn(), setFocus: vi.fn(), current: vi.fn() }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: win.current }));

import { resetWindowFullscreen, windowFullscreen } from "./windowFullscreen";

beforeEach(() => {
  win.current.mockReturnValue(win);
  win.setSimpleFullscreen.mockResolvedValue(undefined);
  win.setFocus.mockResolvedValue(undefined);
  vi.useFakeTimers();
});
afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe("windowFullscreen (#408)", () => {
  it("brings a window left full screen back at the start, and takes no focus for it", async () => {
    resetWindowFullscreen();
    expect(win.setSimpleFullscreen.mock.calls).toEqual([[false]]);
    await vi.advanceTimersByTimeAsync(200);
    expect(win.setFocus).not.toHaveBeenCalled();
  });

  it("gives the keys back to the view once the window has changed", async () => {
    const view = document.createElement("div");
    view.tabIndex = -1;
    view.dataset.rideFullscreen = "";
    document.body.append(view);
    windowFullscreen(true);
    expect(win.setSimpleFullscreen).toHaveBeenCalledWith(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(win.setFocus).toHaveBeenCalled();
    expect(document.activeElement).toBe(view);
    // Without it (left again), the page has them.
    view.remove();
    windowFullscreen(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(document.activeElement).toBe(document.body);
  });

  it("stays an overlay where there is no window to change, or it refuses", async () => {
    win.setSimpleFullscreen.mockRejectedValue("not allowed");
    windowFullscreen(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(win.setFocus).not.toHaveBeenCalled();
    win.setSimpleFullscreen.mockResolvedValue(undefined);
    win.setFocus.mockRejectedValue("not allowed");
    windowFullscreen(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(win.setFocus).toHaveBeenCalledTimes(1);
    // The window goes between the two; or there never was one.
    win.current.mockReturnValueOnce(win).mockImplementation(() => {
      throw new Error("no Tauri");
    });
    windowFullscreen(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(() => windowFullscreen(true)).not.toThrow();
    expect(win.setFocus).toHaveBeenCalledTimes(1);
  });
});
