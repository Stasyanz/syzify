import { describe, it, expect, vi, beforeEach } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { api } from "./tauri";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const mocked = vi.mocked(invoke);

beforeEach(() => {
  vi.clearAllMocks();
});

describe("plugin api wrappers", () => {
  // #347: the plugins an update turned off, as the backend hands them over.
  it("takes the plugins turned off, with no arguments", async () => {
    const off = [{ id: "com.g", name: "Garmin", permissions: ["read:timezone"] }];
    mocked.mockResolvedValueOnce(off);
    expect(await api.takePluginsTurnedOff()).toEqual(off);
    expect(mocked).toHaveBeenCalledWith("take_plugins_turned_off");
  });
});
