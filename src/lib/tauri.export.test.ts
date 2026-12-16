import { describe, it, expect, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { api } from "./tauri";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

describe("export api wrappers (#447)", () => {
  it("exports the original FIT by the activity's id and where to write it", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(undefined);
    await api.exportActivityFit("a1", "/out/ride.fit");
    expect(invoke).toHaveBeenCalledWith("export_activity_fit", { id: "a1", destPath: "/out/ride.fit" });
  });
});
