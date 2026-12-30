import { describe, it, expect, vi, beforeEach } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { api } from "./tauri";

// The wrappers' whole job is the command-name + arg-case mapping — a typo'd
// snake_case name or a camelCase arg key fails only at runtime, so pin them.
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const mocked = vi.mocked(invoke);

beforeEach(() => {
  vi.clearAllMocks();
  mocked.mockResolvedValue(undefined);
});

describe("training api wrappers (#273)", () => {
  it("map to their commands with snake_case names and camelCase args", async () => {
    await api.trainingScan();
    expect(mocked).toHaveBeenLastCalledWith("training_scan", { seconds: null });
    await api.trainingScan(8);
    expect(mocked).toHaveBeenLastCalledWith("training_scan", { seconds: 8 });
    await api.trainingConnect("T", ["PL", "PR"], null);
    expect(mocked).toHaveBeenLastCalledWith("training_connect", { trainer: "T", pedals: ["PL", "PR"], strap: null });
    await api.trainingAddSensor("pedals", ["PL", "PR"]);
    expect(mocked).toHaveBeenLastCalledWith("training_add_sensor", { role: "pedals", addresses: ["PL", "PR"] });
    await api.trainingRemoveSensor("strap");
    expect(mocked).toHaveBeenLastCalledWith("training_remove_sensor", { role: "strap" });
    await api.trainingSetTarget(150);
    expect(mocked).toHaveBeenLastCalledWith("training_set_target", { watts: 150 });
    await api.trainingSetTarget(null);
    expect(mocked).toHaveBeenLastCalledWith("training_set_target", { watts: null });
    await api.trainingFinishPending(1_794_420_000);
    expect(mocked).toHaveBeenLastCalledWith("training_finish_pending", { startUnix: 1_794_420_000 });
    await api.trainingDiscardPending(1_794_420_000);
    expect(mocked).toHaveBeenLastCalledWith("training_discard_pending", { startUnix: 1_794_420_000 });
    await api.trainingSetAntKey("01 23");
    expect(mocked).toHaveBeenLastCalledWith("training_set_ant_key", { key: "01 23" });
    await api.trainingSetAntKey(null);
    expect(mocked).toHaveBeenLastCalledWith("training_set_ant_key", { key: null });
    await api.getLegalText("antKey");
    expect(mocked).toHaveBeenLastCalledWith("get_legal_text", { doc: "antKey" });
    await api.trainingSetWorkoutsDir("/w");
    expect(mocked).toHaveBeenLastCalledWith("training_set_workouts_dir", { dir: "/w" });
    await api.trainingStartWorkout("user/ss.zwo");
    expect(mocked).toHaveBeenLastCalledWith("training_start_workout", { path: "user/ss.zwo" });

    await api.satelliteSetKey("k");
    expect(mocked).toHaveBeenLastCalledWith("satellite_set_key", { key: "k" });

    const bare = [
      [api.trainingBegin, "training_begin"],
      [api.trainingLap, "training_lap"],
      [api.trainingPause, "training_pause"],
      [api.trainingResume, "training_resume"],
      [api.trainingFinish, "training_finish"],
      [api.trainingDiscard, "training_discard"],
      [api.trainingLeave, "training_leave"],
      [api.trainingLive, "training_live"],
      [api.trainingFtp, "training_ftp"],
      [api.trainingHrZones, "training_hr_zones"],
      [api.trainingPending, "training_pending"],
      [api.trainingWorkouts, "training_workouts"],
      [api.trainingAntKey, "training_ant_key"],
      [api.trainingSimTrack, "training_sim_track"],
      [api.satelliteKeyKnown, "satellite_key_known"],
    ] as const;
    for (const [call, command] of bare) {
      await call();
      expect(mocked).toHaveBeenLastCalledWith(command);
    }
  });

  it("names the SIM course commands and their arguments (#366)", async () => {
    await api.trainingCourseCandidates("galib");
    expect(mocked).toHaveBeenLastCalledWith("training_course_candidates", { query: "galib" });
    const source = { kind: "gpx", path: "/r.gpx" } as const;
    await api.trainingCourse(source, false);
    expect(mocked).toHaveBeenLastCalledWith("training_course", { source, reversed: false });
    await api.trainingStartCourse(source, true, 100, 900, "bike-1");
    expect(mocked).toHaveBeenLastCalledWith("training_start_course", { source, reversed: true, startM: 100, finishM: 900, gearId: "bike-1" });
    await api.trainingSetDifficulty(80);
    expect(mocked).toHaveBeenLastCalledWith("training_set_difficulty", { pct: 80 });
    await api.trainingClearCourse();
    expect(mocked).toHaveBeenLastCalledWith("training_clear_course");
    await api.trainingSetGears(true);
    expect(mocked).toHaveBeenLastCalledWith("training_set_gears", { on: true });
    await api.trainingShift(-1);
    expect(mocked).toHaveBeenLastCalledWith("training_shift", { by: -1 });
  });

  it("finds, adds and forgets a device plugin's device (#385)", async () => {
    await api.trainingScanPluginDevices();
    expect(mocked).toHaveBeenLastCalledWith("training_scan_plugin_devices", { seconds: undefined });
    await api.trainingScanPluginDevices(8);
    expect(mocked).toHaveBeenLastCalledWith("training_scan_plugin_devices", { seconds: 8 });
    await api.trainingAddPluginDevice("com.remote", "AA-BB", "Shifter R");
    expect(mocked).toHaveBeenLastCalledWith("training_add_plugin_device", { pluginId: "com.remote", address: "AA-BB", name: "Shifter R" });
    await api.trainingForgetPluginDevice("com.remote");
    expect(mocked).toHaveBeenLastCalledWith("training_forget_plugin_device", { pluginId: "com.remote" });
    await api.trainingDeviceOnLaunch("com.remote", "AA-BB", true);
    expect(mocked).toHaveBeenLastCalledWith("training_device_on_launch", { pluginId: "com.remote", address: "AA-BB", enabled: true });
    await api.trainingChosenPluginDevices();
    expect(mocked).toHaveBeenLastCalledWith("training_chosen_plugin_devices");
  });
});
