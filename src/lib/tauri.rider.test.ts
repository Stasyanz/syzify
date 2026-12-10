import { describe, it, expect, vi, beforeEach } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { api } from "./tauri";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const mocked = vi.mocked(invoke);

beforeEach(() => {
  vi.clearAllMocks();
});

describe("rider profile api wrappers (#360)", () => {
  it("reads the profile with no arguments", async () => {
    const profile = { weight_kg: 72.5, height_cm: null };
    mocked.mockResolvedValueOnce(profile);
    expect(await api.getRiderProfile()).toEqual(profile);
    expect(mocked).toHaveBeenCalledWith("get_rider_profile");
  });

  it("saves the profile as one argument, in kg and cm", async () => {
    mocked.mockResolvedValueOnce(undefined);
    await api.setRiderProfile({ weight_kg: 80, height_cm: 182.9 });
    expect(mocked).toHaveBeenCalledWith("set_rider_profile", { profile: { weight_kg: 80, height_cm: 182.9 } });
  });
});
