// @vitest-environment happy-dom
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { StrictMode } from "react";
import { render, cleanup, fireEvent, screen, waitFor, act } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Link, MemoryRouter, Route, Routes } from "react-router";
import { api } from "../lib/tauri";
import type { FoundDevice, LinkStatus, PendingRide, StickProblem, TrainingLive, WorkoutFile, WorkoutLive, SimLive } from "../lib/types";
import { useLanguageStore } from "../lib/i18n";
import { useToastStore } from "../stores/toastStore";
import { commandError } from "../test/commandError";
import { useSimCourseStore } from "../stores/simCourseStore";

const hook = vi.hoisted(() => ({ live: undefined as TrainingLive | null | undefined }));
vi.mock("../components/training/world/World3D", () => ({
  default: ({ rider, fill }: { rider: { cadence_rpm?: number | null; effort?: number | null }; fill?: boolean }) => (
    <div data-testid="world" data-cadence={String(rider.cadence_rpm)} data-effort={String(rider.effort)} data-fill={String(fill)} />
  ),
}));
vi.mock("../hooks/useTrainingLive", () => ({ useTrainingLive: () => hook.live }));

vi.mock("../lib/tauri", () => ({
  api: {
    trainingScan: vi.fn(),
    getPlugins: vi.fn(),
    trainingChosenPluginDevices: vi.fn(),
    trainingConnect: vi.fn(),
    trainingBegin: vi.fn(),
    trainingLap: vi.fn(),
    trainingPause: vi.fn(),
    trainingResume: vi.fn(),
    trainingSetTarget: vi.fn(),
    trainingFinish: vi.fn(),
    trainingDiscard: vi.fn(),
    trainingLeave: vi.fn(),
    trainingRemoveSensor: vi.fn(),
    trainingFtp: vi.fn(),
    trainingPending: vi.fn(),
    trainingFinishPending: vi.fn(),
    trainingDiscardPending: vi.fn(),
    trainingWorkouts: vi.fn(),
    trainingAntKey: vi.fn(),
    trainingSetAntKey: vi.fn(),
    trainingSetWorkoutsDir: vi.fn(),
    trainingStartWorkout: vi.fn(),
    trainingCourseCandidates: vi.fn(),
    trainingCourse: vi.fn(),
    trainingStartCourse: vi.fn(),
    trainingSetDifficulty: vi.fn(),
    listGear: vi.fn(),
    getRiderProfile: vi.fn(),
  },
}));

const dialog = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => dialog);

const win = vi.hoisted(() => ({ setSimpleFullscreen: vi.fn(() => Promise.resolve()), setFocus: vi.fn(() => Promise.resolve()) }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => win }));

const confirmMock = vi.fn<(opts: unknown) => Promise<boolean>>();
const question = vi.hoisted(() => ({ pending: null as object | null }));
vi.mock("../stores/confirmStore", () => ({
  confirmDialog: (opts: unknown) => confirmMock(opts),
  useConfirmStore: { getState: () => question },
}));

import { Training } from "./Training";
import { useRideViewStore } from "../stores/rideViewStore";

const mocked = vi.mocked(api);

const KEY_PAGE = "https://developer.garmin.com/ant-program/ant-ant-plus/network-keys/";
const AGREEMENT = "https://developer.garmin.com/ant-program/licensing/adopter-agreement/";

/** A search finds `devices`; the stick says `stick`. */
function scanned(devices: FoundDevice[], stick: StickProblem | null = null) {
  mocked.trainingScan.mockResolvedValue({ devices, stick, stick_in_session: false });
}

function link(over: Partial<LinkStatus> = {}): LinkStatus {
  return { role: "trainer", state: "connected", name: null, problem: null, detail: null, ...over };
}

function live(over: Partial<TrainingLive> = {}): TrainingLive {
  return {
    phase: "riding",
    ride_s: 3725,
    lap_s: 125,
    lap: 2,
    watts: 200,
    power_from: "pedals",
    trainer_watts: 212,
    cadence_rpm: 90,
    heart_rate: 141,
    speed_kmh: 36,
    distance_m: 25_400,
    avg_watts: 187,
    peak_w: [null, null, null, null, null],
    profile: "Elite Avanti",
    links: [link({ name: "AVANTI COG" }), link({ role: "pedals", name: "ASSIOMA" }), link({ role: "strap", state: "lost" })],
    warnings: [],
    slept_s: 0,
    erg: null,
    release_unconfirmed: false,
    sim: null,
    devices: [],
    erg_unsupported: false,
    power_match: null,
    workout: null,
    ...over,
  };
}

const routeLive: SimLive = {
  course_id: 1,
  state: "riding",
  distance_m: 1_200,
  distance_left_m: 3_800,
  speed_kmh: 24,
  lat: 45,
  lon: 7,
  elevation_m: 900,
  grade_pct: 6,
  trainer_grade_pct: 3,
  difficulty: 50,
  gears: null,
};

function pending(over: Partial<PendingRide> = {}): PendingRide {
  return { start_unix: 1_794_420_000, ride_s: 1800, locked: false, sealed_elsewhere: false, unreadable: null, ...over };
}

afterEach(() => {
  cleanup();
  useToastStore.setState({ toasts: [] });
});
beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)");
  act(() => useLanguageStore.getState().setPref("en"));
  hook.live = null;
  mocked.trainingPending.mockResolvedValue([]);
  mocked.trainingFtp.mockResolvedValue(244);
  mocked.getPlugins.mockResolvedValue([]);
  mocked.trainingChosenPluginDevices.mockResolvedValue([]);
  scanned([]);
  for (const ok of [
    mocked.trainingConnect,
    mocked.trainingBegin,
    mocked.trainingLap,
    mocked.trainingPause,
    mocked.trainingResume,
    mocked.trainingSetTarget,
    mocked.trainingDiscard,
    mocked.trainingLeave,
    mocked.trainingDiscardPending,
    mocked.trainingSetWorkoutsDir,
    mocked.trainingStartWorkout,
    mocked.trainingSetAntKey,
  ]) {
    ok.mockResolvedValue(undefined);
  }
  mocked.trainingWorkouts.mockResolvedValue({ dir: null, missing: false, workouts: [] });
  mocked.trainingCourseCandidates.mockResolvedValue([]);
  mocked.listGear.mockResolvedValue([]);
  mocked.getRiderProfile.mockResolvedValue({ weight_kg: 72.5, height_cm: 180 });
  mocked.trainingAntKey.mockResolvedValue({ built_in: true, known: true, page: KEY_PAGE, agreement: AGREEMENT });
  mocked.trainingFinish.mockResolvedValue({ kind: "imported", activity_id: "new-ride" });
  mocked.trainingFinishPending.mockResolvedValue({ kind: "imported", activity_id: "old-ride" });
  confirmMock.mockResolvedValue(true);
});

/** The page; `again()` draws it once more with the same client (after
 * `hook.live` changed, as an event would). */
function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = () => (
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={["/training"]}>
        <Link to="/elsewhere">go elsewhere</Link>
        <Routes>
          <Route path="/training" element={<Training />} />
          <Route path="/activity/:id" element={<p>activity page</p>} />
          <Route path="/elsewhere" element={<p>elsewhere</p>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  );
  const view = render(tree());
  return { ...view, again: () => view.rerender(tree()) };
}

/** The devices in the corner: its button, and its panel if it is open. */
const corner = () => screen.getByRole("button", { name: /^Devices\./ });
const panel = () => screen.queryByRole("dialog", { name: "Devices" });

const toasts = () => useToastStore.getState().toasts.map((t) => t.message);

describe("Training before a session", () => {
  it("shows nothing until it knows whether a session runs", () => {
    hook.live = undefined;
    renderPage();
    expect(screen.queryByText("Devices")).toBeNull();
  });

  it("offers the rides a crash left: finish one into the library, discard another", async () => {
    mocked.trainingPending.mockResolvedValue([
      pending(),
      pending({ start_unix: 1_794_430_000, ride_s: null, locked: true }),
      pending({ start_unix: 1_794_440_000, ride_s: null, unreadable: "the journal cannot be read: empty" }),
      pending({ start_unix: 1_794_450_000, ride_s: null, sealed_elsewhere: true }),
    ]);
    renderPage();
    expect(await screen.findByText("Unfinished rides")).toBeTruthy();
    expect(screen.getByRole("note", { name: /A crash or a closed app cut these rides short/ }).parentElement?.textContent).toBe("Unfinished rides");
    // The heading is called by its own words alone, and they are said once.
    expect(screen.getByRole("heading", { name: "Unfinished rides" })).toBeTruthy();
    expect(screen.queryByText(/A crash or a closed app cut these rides short/)).toBeNull();
    expect(screen.getByText(/30:00/)).toBeTruthy();
    expect(screen.getByText("Encrypted: unlock the vault to finish it.")).toBeTruthy();
    expect(screen.getByText("Cannot be read: the journal cannot be read: empty")).toBeTruthy();
    expect(screen.getByText(/another vault's key/)).toBeTruthy();
    // Only the readable one can be finished; each can be discarded.
    expect(screen.getAllByText("Finish")).toHaveLength(1);
    fireEvent.click(screen.getAllByText("Discard")[2]);
    await waitFor(() => expect(mocked.trainingDiscardPending).toHaveBeenCalledWith(1_794_440_000));
    fireEvent.click(screen.getByText("Finish"));
    await waitFor(() => expect(mocked.trainingFinishPending).toHaveBeenCalledWith(1_794_420_000));
    expect(await screen.findByText("activity page")).toBeTruthy();
  });

  it("opens a left-over ride finished, but not once the user has left", async () => {
    let done: (f: { kind: "imported"; activity_id: string }) => void = () => {};
    mocked.trainingFinishPending.mockReturnValue(new Promise((resolve) => (done = resolve)));
    mocked.trainingPending.mockResolvedValue([pending()]);
    renderPage();
    fireEvent.click(await screen.findByText("Finish"));
    fireEvent.click(screen.getByText("go elsewhere"));
    await act(async () => done({ kind: "imported", activity_id: "old-ride" }));
    expect(screen.getByText("elsewhere")).toBeTruthy();
    expect(screen.queryByText("activity page")).toBeNull();
  });

  it("says why a left-over ride did not finish, and keeps it when the discard is called off", async () => {
    mocked.trainingPending.mockResolvedValue([pending()]);
    mocked.trainingFinishPending.mockRejectedValue(commandError("vault.locked", "The vault is locked — unlock it first"));
    confirmMock.mockResolvedValue(false);
    renderPage();
    fireEvent.click(await screen.findByText("Finish"));
    await waitFor(() => expect(toasts()).toContain("The vault is locked — unlock it first"));
    fireEvent.click(screen.getByText("Discard"));
    await waitFor(() => expect(confirmMock).toHaveBeenCalled());
    expect(mocked.trainingDiscardPending).not.toHaveBeenCalled();
  });

  it("shows the device chosen for a plugin before a ride, where the devices are picked", async () => {
    renderPage();
    await act(async () => {});
    expect(screen.queryByRole("region", { name: "Plugin devices", hidden: true })).toBeNull();
    cleanup();
    mocked.trainingChosenPluginDevices.mockResolvedValue([{ plugin_id: "com.remote", plugin_name: "Remote", address: "AA-BB", name: "Shifter R", connect_on_launch: false, early: null }]);
    renderPage();
    const block = await screen.findByRole("region", { name: "Plugin devices", hidden: true });
    expect(block.textContent).toContain("Remote");
    expect(block.textContent).toContain("Joins when you connect the trainer");
  });

  it("shows the remote in the devices button before the trainer is switched on", async () => {
    mocked.trainingChosenPluginDevices.mockResolvedValue([{
      plugin_id: "com.remote", plugin_name: "Remote", address: "AA", name: "Shifter", connect_on_launch: true,
      early: { plugin_id: "com.remote", plugin_name: "Remote", status: "ready", problem: null, label: "−",
        plugin_error: false, battery_pct: 75, not_shifting: false },
    }]);
    renderPage();
    await waitFor(() => expect(corner().textContent).toContain("Remote · Connected"));
    expect(corner().getAttribute("aria-label")).toContain("Remote: Connected");
    expect(mocked.trainingConnect).not.toHaveBeenCalled();
  });

  it("searches, preselects the first trainer and connects the picks", async () => {
    scanned([
      { role: "trainer", radio: "ble", address: "T1", name: "AVANTI COG", other_side: null, lone_side: false },
      { role: "trainer", radio: "ble", address: "T2", name: null, other_side: null, lone_side: false },
      { role: "trainer", radio: "ant", address: "ant:17:14830", name: "Elite 14830", other_side: null, lone_side: false },
      { role: "pedals", radio: "ble", address: "P1", name: "ASSIOMA55430L", other_side: null, lone_side: false },
      { role: "strap", radio: "ble", address: "H1", name: "HRM-Pro", other_side: null, lone_side: false },
    ]);
    renderPage();
    fireEvent.click(screen.getByText("Search for devices"));
    expect(await screen.findByText("AVANTI COG")).toBeTruthy();
    expect(screen.getByText("Unnamed device")).toBeTruthy();
    expect(screen.getByText("Search again")).toBeTruthy();
    // The same trainer both ways: which way it goes is said.
    expect(screen.getAllByText("Bluetooth")).toHaveLength(4);
    expect(screen.getAllByText("ANT+ stick")).toHaveLength(1);
    fireEvent.click(screen.getByText("ASSIOMA55430L"));
    fireEvent.click(screen.getByText("Connect"));
    await waitFor(() => expect(mocked.trainingConnect).toHaveBeenCalledWith("T1", ["P1"], null));
    fireEvent.click(screen.getByText("Elite 14830"));
    fireEvent.click(screen.getByText("Connect"));
    await waitFor(() => expect(mocked.trainingConnect).toHaveBeenLastCalledWith("ant:17:14830", ["P1"], null));
  });

  it("asks for the ANT+ network key when the build has none, checks it, then says nothing more (#277, #301)", async () => {
    mocked.trainingAntKey.mockResolvedValue({ built_in: false, known: false, page: KEY_PAGE, agreement: AGREEMENT });
    renderPage();
    fireEvent.click(corner());
    const box = await screen.findByRole("region", { name: "ANT+ USB stick" });
    expect(box.textContent).toContain("Garmin publishes it");
    expect(screen.getByText("The ANT+ network key on Garmin's site").getAttribute("href")).toBe(KEY_PAGE);
    expect(screen.getByText("The ANT+ Adopter Agreement").getAttribute("href")).toBe(AGREEMENT);
    const save = screen.getByText("Save") as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    const field = screen.getByLabelText("ANT+ network key");
    mocked.trainingSetAntKey.mockRejectedValueOnce(commandError("training.badAntKey", "That is not the ANT+ network key"));
    fireEvent.change(field, { target: { value: "01 23 45 67 89 ab cd ef" } });
    fireEvent.click(save);
    expect(await screen.findByText("That is not the ANT+ network key")).toBeTruthy();
    expect(mocked.trainingSetAntKey).toHaveBeenCalledWith("01 23 45 67 89 ab cd ef");
    // The right one: kept, and the box goes.
    mocked.trainingAntKey.mockResolvedValue({ built_in: false, known: true, page: KEY_PAGE, agreement: AGREEMENT });
    fireEvent.submit(field.closest("form")!);
    await waitFor(() => expect(screen.queryByRole("region", { name: "ANT+ USB stick" })).toBeNull());
    expect(mocked.trainingSetAntKey).toHaveBeenLastCalledWith("01 23 45 67 89 ab cd ef");
    // Built in: nothing to ask.
    cleanup();
    mocked.trainingAntKey.mockResolvedValue({ built_in: true, known: true, page: KEY_PAGE, agreement: AGREEMENT });
    renderPage();
    fireEvent.click(corner());
    await screen.findByText("Search for devices");
    expect(screen.queryByRole("region", { name: "ANT+ USB stick" })).toBeNull();
    // Not known whether there is one: said, not hidden.
    cleanup();
    mocked.trainingAntKey.mockRejectedValue(commandError(null, "database is locked"));
    renderPage();
    fireEvent.click(corner());
    const failed = await screen.findByRole("region", { name: "ANT+ USB stick" });
    expect(failed.textContent).toContain("database is locked");
  });

  it("says it is searching while it searches", async () => {
    mocked.trainingScan.mockReturnValue(new Promise(() => {}));
    renderPage();
    fireEvent.click(screen.getByText("Search for devices"));
    expect(await screen.findByText("Searching…")).toBeTruthy();
  });

  it("offers a pedal pair as one and links both its sides (#284)", async () => {
    scanned([
      { role: "trainer", radio: "ble", address: "T1", name: "AVANTI COG", other_side: null, lone_side: false },
      { role: "pedals", radio: "ble", address: "PL", name: "ASSIOMA55430L + ASSIOMA61026R", other_side: "PR", lone_side: false },
      { role: "pedals", radio: "ble", address: "QR", name: "ASSIOMA77001R", other_side: null, lone_side: true },
    ]);
    renderPage();
    fireEvent.click(screen.getByText("Search for devices"));
    expect(await screen.findByText("ASSIOMA55430L + ASSIOMA61026R")).toBeTruthy();
    expect(screen.getByText("both pedals")).toBeTruthy();
    expect(screen.getByText(/one pedal of a pair/)).toBeTruthy();
    fireEvent.click(screen.getByText("ASSIOMA55430L + ASSIOMA61026R"));
    fireEvent.click(screen.getByText("Connect"));
    await waitFor(() => expect(mocked.trainingConnect).toHaveBeenCalledWith("T1", ["PL", "PR"], null));
  });

  it("shows each device as a tile of its own, the picked one marked, a radio under each (#315)", async () => {
    scanned([
      { role: "trainer", radio: "ble", address: "T1", name: "AVANTI COG", other_side: null, lone_side: false },
      { role: "trainer", radio: "ant", address: "ant:17:14830", name: "Elite 14830", other_side: null, lone_side: false },
      { role: "pedals", radio: "ble", address: "P1", name: "ASSIOMA55430L", other_side: null, lone_side: false },
    ]);
    renderPage();
    fireEvent.click(corner());
    fireEvent.click(screen.getByText("Search for devices"));
    const avanti = (await screen.findByRole("radio", { name: /AVANTI COG/ })) as HTMLInputElement;
    const elite = screen.getByRole("radio", { name: /Elite 14830/ }) as HTMLInputElement;
    const [noPedals] = screen.getAllByRole("radio", { name: "None" }) as HTMLInputElement[];
    const tile = (radio: HTMLElement) => radio.closest("label")!;
    const has = (radio: HTMLElement, cls: string) => tile(radio).classList.contains(cls);
    const icon = (radio: HTMLElement, name: string) => tile(radio).querySelector(`svg.lucide-${name}`);
    /** Picked as it looks: the accent border and the check. */
    const looksPicked = (radio: HTMLElement) =>
      has(radio, "border-accent") && icon(radio, "check") != null;
    // The first trainer and no pedals, to begin with: each tile says so.
    expect([avanti.checked, elite.checked, noPedals.checked]).toEqual([true, false, true]);
    expect([looksPicked(avanti), looksPicked(elite), looksPicked(noPedals)]).toEqual([true, false, true]);
    expect(icon(avanti, "bike")!.classList.contains("text-accent")).toBe(true);
    expect(icon(elite, "bike")!.classList.contains("text-accent")).toBe(false);
    // The radio covers its tile, unseen.
    expect(avanti.classList.contains("opacity-0") && avanti.classList.contains("inset-0")).toBe(true);
    // Each says how it is linked.
    expect([icon(avanti, "bluetooth") != null, icon(avanti, "usb") != null]).toEqual([true, false]);
    expect([icon(elite, "bluetooth") != null, icon(elite, "usb") != null]).toEqual([false, true]);
    // A click anywhere on another tile picks it.
    fireEvent.click(screen.getByText("Elite 14830"));
    expect([avanti.checked, elite.checked]).toEqual([false, true]);
    expect([looksPicked(avanti), looksPicked(elite)]).toEqual([false, true]);
    // "None" is drawn lighter than a device while not picked, and its
    // no-entry sign never in the accent; a device is never dashed.
    expect(has(noPedals, "border-dashed")).toBe(false);
    expect(icon(noPedals, "ban")!.classList.contains("text-accent")).toBe(false);
    const pedals = screen.getByRole("radio", { name: /ASSIOMA55430L/ });
    expect(icon(pedals, "zap")).not.toBeNull();
    fireEvent.click(screen.getByText("ASSIOMA55430L"));
    expect(has(noPedals, "border-dashed")).toBe(true);
    expect(looksPicked(noPedals)).toBe(false);
    expect([avanti, elite, pedals].some((r) => has(r, "border-dashed"))).toBe(false);
  });

  it("lets pedals and a strap be left out again", async () => {
    scanned([
      { role: "trainer", radio: "ble", address: "T1", name: "AVANTI COG", other_side: null, lone_side: false },
      { role: "pedals", radio: "ble", address: "P1", name: "ASSIOMA55430L", other_side: null, lone_side: false },
    ]);
    renderPage();
    fireEvent.click(screen.getByText("Search for devices"));
    fireEvent.click(await screen.findByText("ASSIOMA55430L"));
    fireEvent.click(screen.getAllByText("None")[0]);
    fireEvent.click(screen.getByText("Connect"));
    await waitFor(() => expect(mocked.trainingConnect).toHaveBeenCalledWith("T1", [], null));
  });

  it("only finishes left-over rides where a trainer cannot be ridden", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Windows NT 10.0; Win64; x64)");
    mocked.trainingPending.mockResolvedValue([pending()]);
    renderPage();
    expect(await screen.findByText("Unfinished rides")).toBeTruthy();
    expect(screen.getByText(/Riding a trainer needs macOS/)).toBeTruthy();
    expect(screen.queryByText("Search for devices")).toBeNull();
  });

  it("says why a discard failed", async () => {
    mocked.trainingPending.mockResolvedValue([pending()]);
    mocked.trainingDiscardPending.mockRejectedValue(commandError("training.noSuchRide", "That ride is gone"));
    renderPage();
    fireEvent.click(await screen.findByText("Discard"));
    await waitFor(() => expect(toasts()).toContain("That ride is gone"));
  });

  it("says when nothing or no trainer was found, and why a search failed", async () => {
    renderPage();
    fireEvent.click(screen.getByText("Search for devices"));
    expect(await screen.findByText(/Nothing found/)).toBeTruthy();

    scanned([{ role: "strap", radio: "ble", address: "H1", name: "HRM-Pro", other_side: null, lone_side: false }]);
    fireEvent.click(screen.getByText("Search again"));
    expect(await screen.findByText(/No trainer found/)).toBeTruthy();
    expect((screen.getByText("Connect") as HTMLButtonElement).disabled).toBe(true);

    // The stick could not search along: said, whatever was found.
    scanned([], { kind: "in_use" });
    fireEvent.click(screen.getByText("Search again"));
    expect(await screen.findByText(/another app is using it \(Zwift, Garmin Express\)/)).toBeTruthy();
    // Linux without the udev rule: what to do, not the system's "permission denied".
    scanned([], { kind: "no_access" });
    fireEvent.click(screen.getByText("Search again"));
    expect(await screen.findByText(/Syzify may not use it\. Install the udev rule/)).toBeTruthy();
    scanned([], { kind: "other", detail: "the ANT stick refused message 0x46 (code 0x28)" });
    fireEvent.click(screen.getByText("Search again"));
    expect(await screen.findByText("The ANT+ stick did not search: the ANT stick refused message 0x46 (code 0x28)")).toBeTruthy();

    mocked.trainingScan.mockRejectedValue(commandError("training.bluetoothOff", "Bluetooth is off"));
    fireEvent.click(screen.getByText("Search again"));
    expect(await screen.findByText("Bluetooth is off")).toBeTruthy();
  });
});

describe("The devices in the corner", () => {
  const looks = () => [...corner().querySelectorAll("[data-look]")].map((i) => (i as HTMLElement).dataset.look);
  const loop = { id: "r1", title: "Loop", start_time: "2026-07-01T08:00:00+02:00", sport_type: "ride" as const, distance_m: 2_000, elev_gain_m: 0, location_name: null };
  const course = {
    name: "Loop",
    total_m: 2_000,
    has_elevation: true,
    simulated: false,
    points: Array.from({ length: 5 }, (_, i) => ({ distance_m: i * 500, lat: 45 + i * 0.004, lon: 7, elevation_m: 100, grade_pct: 0 })),
  };

  it("lets a route be picked first, and keeps it as the devices connect", async () => {
    mocked.trainingCourseCandidates.mockResolvedValue([loop]);
    mocked.trainingCourse.mockResolvedValue(course);
    const { again } = renderPage();
    // The route first, then the way to the devices; nothing to start yet.
    const picker = screen.getByRole("region", { name: "Ride a route" });
    const connect = screen.getByRole("button", { name: "Connect the trainer" });
    expect(picker.compareDocumentPosition(connect) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Start" })).toBeNull();
    expect(screen.getByText(/You can ride without a route too/)).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: /Loop/ }));
    expect(await screen.findByText("Then Start rides this route.")).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/Start:/), { target: { value: "300" } });

    // Connected: the panel closes, the route is as it was.
    fireEvent.click(connect);
    expect(panel()).toBeTruthy();
    hook.live = live({ phase: "pairing", ride_s: 0, links: [link()] });
    again();
    expect(panel()).toBeNull();
    expect(screen.queryByRole("button", { name: "Connect the trainer" })).toBeNull();
    expect(screen.getByText("Start rides this route.")).toBeTruthy();
    expect(useSimCourseStore.getState().chosen).toMatchObject({ start: 300, finish: 2_000 });
    expect(mocked.trainingCourse).toHaveBeenCalledTimes(1);
    // Under the route: Start, then the numbers, then ERG and the workouts.
    const order = [
      screen.getByRole("region", { name: "Ride a route" }),
      screen.getByRole("button", { name: "Start" }),
      screen.getByRole("group", { name: "Power" }),
      screen.getByRole("region", { name: "ERG mode" }),
    ];
    for (let i = 1; i < order.length; i++) expect(order[i - 1].compareDocumentPosition(order[i]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Disconnected again: still there.
    hook.live = null;
    again();
    expect(useSimCourseStore.getState().chosen).toMatchObject({ start: 300, finish: 2_000 });
  });

  it("opens and closes on its button, Escape and a click elsewhere, and keeps what a search found", async () => {
    scanned([{ role: "trainer", radio: "ble", address: "T1", name: "AVANTI COG", other_side: null, lone_side: false }]);
    renderPage();
    expect(panel()).toBeNull();
    fireEvent.click(corner());
    expect(corner().getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(screen.getByText("Search for devices"));
    expect(await screen.findByRole("radio", { name: /AVANTI COG/ })).toBeTruthy();
    // Inside it a click keeps it.
    fireEvent.mouseDown(screen.getByText("AVANTI COG"));
    expect(panel()).toBeTruthy();
    const heard = vi.fn();
    window.addEventListener("keydown", heard);
    fireEvent.keyDown(document.body, { key: "a" });
    expect(panel()).toBeTruthy();
    fireEvent.keyDown(document.body, { key: "Escape" });
    window.removeEventListener("keydown", heard);
    expect(panel()).toBeNull();
    // That Escape was the panel's alone.
    expect(heard.mock.calls.map(([e]) => (e as KeyboardEvent).key)).toEqual(["a"]);
    fireEvent.click(corner());
    expect(screen.getByRole("radio", { name: /AVANTI COG/ })).toBeTruthy();
    fireEvent.mouseDown(screen.getByText("Indoor ride"));
    expect(panel()).toBeNull();
    fireEvent.click(corner());
    fireEvent.click(corner());
    expect(panel()).toBeNull();
  });

  it("shows at a glance which devices are linked, and says it in words", () => {
    const { again } = renderPage();
    expect(looks()).toEqual(["none", "none", "none"]);
    expect(corner().textContent).toBe("Not connected");
    expect(corner().getAttribute("aria-label")).toBe("Devices. Not connected");

    const remote = { plugin_id: "com.remote", plugin_name: "Remote", problem: null, label: null, plugin_error: false, battery_pct: null, not_shifting: false };
    hook.live = live({
      phase: "pairing",
      links: [link({ state: "searching" }), link({ role: "pedals", name: "ASSIOMA", state: "lost" })],
      devices: [{ ...remote, status: "connecting" }],
    });
    again();
    expect(looks()).toEqual(["searching", "searching", "none", "searching"]);
    expect(corner().textContent).toBe("Not connected");

    hook.live = live({
      links: [link({ name: "AVANTI COG" }), link({ role: "strap", state: "failed", problem: "radio_off" })],
      devices: [{ ...remote, status: "ready" }, { ...remote, plugin_id: "com.other", plugin_name: "Other", status: "refused" }],
    });
    again();
    expect(looks()).toEqual(["connected", "none", "failed", "connected", "failed"]);
    expect(corner().textContent).toBe("AVANTI COG");
    expect(corner().getAttribute("aria-label")).toContain("Trainer: connected; Heart rate strap: Bluetooth is off");
    // The panel has each by name; a ride is not disconnected from it.
    fireEvent.click(corner());
    expect(panel()!.textContent).toContain("Trainer AVANTI COG connected");
    expect(screen.queryByRole("button", { name: "Disconnect" })).toBeNull();

    // A trainer that gave no name.
    hook.live = live({ links: [link()] });
    again();
    expect(corner().textContent).toBe("Connected");
  });

  it("says on the page what a plugin's device is in trouble with, and never in green", () => {
    const remote = { plugin_id: "com.remote", plugin_name: "Remote", status: "ready" as const, problem: null, label: null, plugin_error: false, battery_pct: 80, not_shifting: false };
    const strap = link({ role: "strap" });
    const said = () => screen.queryByRole("list", { name: "Devices" })?.textContent ?? null;
    hook.live = live({ links: [link(), strap], devices: [{ ...remote, label: "Gear 5" }] });
    const { again } = renderPage();
    expect([said(), looks()[3]]).toEqual([null, "connected"]);
    const cases = [
      [{ not_shifting: true }, /^Remote Turn the virtual gears on/, "connected"],
      [{ plugin_error: true, label: "Wrong firmware" }, /^Remote Wrong firmware$/, "failed"],
      [{ status: "searching" as const }, /^Remote ./, "searching"],
      [{ status: "refused" as const }, /^Remote ./, "failed"],
    ] as const;
    for (const [over, words, look] of cases) {
      hook.live = live({ links: [link(), strap], devices: [{ ...remote, ...over }] });
      again();
      expect(said()).toMatch(words);
      expect(looks()[3]).toBe(look);
      // The corner's name says the same.
      expect(corner().getAttribute("aria-label")).toContain(said()!.replace("Remote ", "Remote: "));
    }
    hook.live = live({ phase: "finishing", links: [link(), strap], devices: [{ ...remote, status: "refused" }] });
    again();
    expect(said()).toBeNull();
  });

  it("leaves Escape to full screen, opened over the panel", () => {
    hook.live = live({ sim: routeLive });
    renderPage();
    fireEvent.click(corner());
    expect(panel()).toBeTruthy();
    fireEvent.keyDown(window, { key: "f", code: "KeyF" });
    expect(useRideViewStore.getState().fullscreen).toBe(true);
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(useRideViewStore.getState().fullscreen).toBe(false);
    expect(panel()).toBeNull();
  });

  it("takes the focus before the ride and gives it back, and leaves it alone during one", () => {
    const { again } = renderPage();
    fireEvent.click(screen.getByRole("button", { name: "Connect the trainer" }));
    expect(document.activeElement).toBe(panel());
    expect(panel()!.getAttribute("tabindex")).toBe("-1");
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(document.activeElement).toBe(corner());
    // In a ride the gears and Space would go quiet in it.
    corner().blur();
    hook.live = live();
    again();
    fireEvent.click(corner());
    expect(panel()).toBeTruthy();
    expect(document.activeElement).toBe(document.body);
    // Nor may a click in it give it the focus, as WebKit would.
    expect(panel()!.hasAttribute("tabindex")).toBe(false);
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(document.activeElement).toBe(document.body);
  });

  it("is no taller than the window leaves it, under whatever is above the page", () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ top: 100 } as DOMRect);
    const height = vi.spyOn(window, "innerHeight", "get").mockReturnValue(600);
    renderPage();
    fireEvent.click(corner());
    expect(panel()!.style.maxHeight).toBe("488px");
    height.mockReturnValue(800);
    fireEvent(window, new Event("resize"));
    expect(panel()!.style.maxHeight).toBe("688px");
    height.mockRestore();
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockRestore();
  });

  it("offers no route before the ride while ERG or a workout drives the trainer", async () => {
    const workout = { name: "SS", step: 0, steps: 2, elapsed_s: 60, total_s: 600, step_left_s: 240, free: false, cadence: null, next: null, cue: null, done: false };
    const offered = () => screen.queryByRole("region", { name: "Ride a route" }) != null;
    const before = { phase: "pairing" as const, links: [link()] };
    hook.live = live(before);
    const { again } = renderPage();
    expect(offered()).toBe(true);
    // None picked: Start is not said to ride one.
    expect(screen.queryByText("Start rides this route.")).toBeNull();
    for (const [over, offers] of [
      [{ erg: { target_w: 150, state: "ready" as const } }, false],
      [{ workout }, false],
      [{ workout: { ...workout, done: true } }, true],
    ] as const) {
      hook.live = live({ ...before, ...over });
      again();
      expect(offered()).toBe(offers);
    }
  });

  it("says why the list of routes could not be read", async () => {
    mocked.trainingCourseCandidates.mockRejectedValue(commandError("vault.locked", "The vault is locked — unlock it first"));
    renderPage();
    expect((await screen.findByRole("alert")).textContent).toBe("The vault is locked — unlock it first");
  });

  it("has no corner and no route where a trainer cannot be ridden", () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Windows NT 10.0; Win64; x64)");
    const { again } = renderPage();
    expect(screen.queryByRole("button", { name: /^Devices\./ })).toBeNull();
    expect(screen.queryByRole("region", { name: "Ride a route" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Connect the trainer" })).toBeNull();
    // A session there all the same has its corner.
    hook.live = live();
    again();
    expect(corner()).toBeTruthy();
  });
});

describe("Training while pairing", () => {
  it("starts once the trainer is heard, or disconnects", async () => {
    hook.live = live({ phase: "pairing", ride_s: 0, links: [link({ state: "searching" })] });
    renderPage();
    expect((screen.getByText("Start") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/Nothing is recorded yet/)).toBeTruthy();
    expect(screen.getByText("searching…")).toBeTruthy();

    cleanup();
    hook.live = live({ phase: "pairing", ride_s: 0, links: [link()] });
    renderPage();
    fireEvent.click(screen.getByText("Start"));
    await waitFor(() => expect(mocked.trainingBegin).toHaveBeenCalled());
    fireEvent.click(corner());
    mocked.trainingLeave.mockRejectedValueOnce(commandError("training.none", "No trainer is connected"));
    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(toasts()).toContain("No trainer is connected"));
    expect(mocked.trainingLeave).toHaveBeenCalledTimes(1);
  });

  it("calls the search off, and disconnects only what the session holds (#489)", async () => {
    const says = () => screen.getAllByRole("button").filter((b) => b.textContent === "Cancel" || b.textContent === "Disconnect").map((b) => b.textContent);
    const pairing = { phase: "pairing" as const, ride_s: 0 };
    // Every device still searched for: there is nothing to disconnect.
    hook.live = live({ ...pairing, links: [link({ state: "searching" }), link({ role: "strap", state: "searching" })] });
    const { again } = renderPage();
    fireEvent.click(corner());
    expect(says()).toEqual(["Cancel"]);
    // The same button, and what it does is the same.
    mocked.trainingLeave.mockResolvedValueOnce(undefined);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(mocked.trainingLeave).toHaveBeenCalledTimes(1));
    // Linked and lost between two reports, searched for again: the session holds it, though the panel never saw
    // it linked.
    hook.live = live({ ...pairing, links: [link({ state: "searching" }), link({ role: "strap", state: "lost" })] });
    again();
    expect(says()).toEqual(["Disconnect"]);
    // One device linked, the other still searched for.
    hook.live = live({ ...pairing, links: [link({ state: "searching" }), link({ role: "strap", name: "HRM" })] });
    again();
    expect(says()).toEqual(["Disconnect"]);
    // The radio turned off: the trainer that was linked has its name still, and is held no more.
    hook.live = live({ ...pairing, links: [link({ name: "AVANTI COG", state: "failed", problem: "radio_off" }), link({ role: "strap", state: "failed", problem: "radio_off" })] });
    again();
    expect(says()).toEqual(["Cancel"]);
  });

  it("removes a strap in the ride, pedals before it, never the trainer (#430)", async () => {
    hook.live = live();
    renderPage();
    fireEvent.click(corner());
    expect(screen.queryByRole("button", { name: "Remove: Trainer" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Remove: Power pedals" })).toBeNull();
    mocked.trainingRemoveSensor.mockResolvedValueOnce(undefined);
    fireEvent.click(screen.getByRole("button", { name: "Remove: Heart rate strap" }));
    await waitFor(() => expect(mocked.trainingRemoveSensor).toHaveBeenCalledWith("strap"));
    cleanup();
    hook.live = live({ phase: "pairing", ride_s: 0 });
    renderPage();
    fireEvent.click(corner());
    mocked.trainingRemoveSensor.mockRejectedValueOnce(commandError("training.none", "No trainer is connected"));
    fireEvent.click(screen.getByRole("button", { name: "Remove: Power pedals" }));
    await waitFor(() => expect(toasts()).toContain("No trainer is connected"));
  });

  it("offers to add what the session lacks, in the corner (#430)", () => {
    hook.live = live({ phase: "pairing", ride_s: 0, links: [link()] });
    renderPage();
    fireEvent.click(corner());
    expect(screen.getByRole("region", { name: "Add a device" })).toBeTruthy();
    cleanup();
    hook.live = live();
    renderPage();
    fireEvent.click(corner());
    expect(screen.queryByRole("region", { name: "Add a device" })).toBeNull();
  });

  it("names why a device is not available", () => {
    hook.live = live({
      phase: "pairing",
      links: [
        link({ state: "failed", problem: "permission_denied" }),
        link({ role: "pedals", state: "failed", problem: "radio_off" }),
        link({ role: "strap", state: "failed", problem: "adapter_gone" }),
      ],
    });
    renderPage();
    expect(screen.getByText(/Bluetooth not allowed/)).toBeTruthy();
    expect(screen.getByText("Bluetooth is off")).toBeTruthy();
    expect(screen.getByText("no Bluetooth adapter")).toBeTruthy();
    cleanup();
    hook.live = live({
      phase: "pairing",
      links: [link({ state: "failed", problem: "stick_gone" }), link({ role: "pedals", state: "failed", problem: "stick_busy" })],
    });
    renderPage();
    expect(screen.getByText("no ANT+ stick, or it was unplugged")).toBeTruthy();
    expect(screen.getByText("another app is using the ANT+ stick")).toBeTruthy();
    cleanup();
    hook.live = live({ phase: "pairing", links: [link({ state: "failed", problem: "stick_denied" })] });
    renderPage();
    expect(screen.getByText("Syzify may not use the ANT+ stick: install the udev rule and plug it in again")).toBeTruthy();
    cleanup();
    hook.live = live({ phase: "pairing", links: [link({ state: "failed", problem: "other", detail: "boom" })] });
    renderPage();
    expect(screen.getByText("not available: boom")).toBeTruthy();
  });
});

describe("Training during the ride", () => {
  it("shows the ride and its zone, the links quietly", async () => {
    hook.live = live();
    renderPage();
    expect(screen.getByRole("group", { name: "Power" }).textContent).toContain("200 W");
    expect(await screen.findByText("Z3 · 82% of FTP")).toBeTruthy();
    expect(screen.getByRole("group", { name: "Cadence" }).textContent).toContain("90 rpm");
    expect(screen.getByRole("group", { name: "Heart rate" }).textContent).toContain("141 bpm");
    expect(screen.getByRole("group", { name: "Speed" }).textContent).toContain("36.0 km/h");
    expect(screen.getByRole("group", { name: "Time" }).textContent).toContain("1:02:05");
    expect(screen.getByRole("group", { name: "Distance" }).textContent).toContain("25.40 km");
    expect(screen.getByRole("group", { name: "Lap 2" }).textContent).toContain("2:05");
    expect(screen.getByRole("group", { name: "Average power" }).textContent).toContain("187 W");
    // Only what is not linked is said in the page.
    expect(screen.getByRole("list", { name: "Devices" }).textContent).toBe("Heart rate strap reconnecting…");
    expect(screen.getByText("Elite Avanti")).toBeTruthy();
    // No device plugin: no plugin devices' card.
    expect(screen.queryByRole("region", { name: "Plugin devices" })).toBeNull();
  });

  it("shows a device plugin's device in the ride, and not while it ends (#385)", async () => {
    const device = {
      plugin_id: "com.remote",
      plugin_name: "Remote",
      status: "ready" as const,
      problem: null,
      label: null,
      plugin_error: false,
      battery_pct: 80,
      not_shifting: false,
    };
    hook.live = live({ devices: [device] });
    // Chosen ahead too: in the ride the block is the ride's, which neither asks for that nor shows its card.
    mocked.trainingChosenPluginDevices.mockResolvedValue([{ plugin_id: "com.remote", plugin_name: "Remote", address: "AA-BB", name: "Shifter R", connect_on_launch: false, early: null }]);
    const page = renderPage();
    expect(corner().getAttribute("aria-label")).toContain("Remote: ");
    fireEvent.click(corner());
    await act(async () => {});
    expect(screen.getByRole("region", { name: "Plugin devices" }).textContent).toContain("Remote");
    expect(screen.getByRole("region", { name: "Plugin devices" }).textContent).not.toContain("Joins when you connect the trainer");
    expect(mocked.trainingChosenPluginDevices).not.toHaveBeenCalled();
    hook.live = live({ devices: [device], phase: "finishing" });
    page.again();
    expect(screen.queryByRole("region", { name: "Plugin devices" })).toBeNull();
  });

  it("says when there is no FTP, what the trainer measures, a sleep and a failing disk", async () => {
    mocked.trainingFtp.mockResolvedValue(null);
    hook.live = live({ slept_s: 65, warnings: ["No space left on device"] });
    renderPage();
    expect(await screen.findByText(/Zones show once/)).toBeTruthy();
    expect(screen.getByText(/The computer slept for 1:05/)).toBeTruthy();
    expect(screen.getByText(/No space left on device/)).toBeTruthy();
    cleanup();
    mocked.trainingFtp.mockResolvedValue(244);
    hook.live = live({ watts: null, power_from: "pedals" });
    renderPage();
    expect(await screen.findByText("Trainer: 212 W")).toBeTruthy();
  });

  it("takes a lap, pauses and finishes, staying with the devices and linking to the new activity", async () => {
    hook.live = live();
    renderPage();
    fireEvent.click(screen.getByText("Lap"));
    await waitFor(() => expect(mocked.trainingLap).toHaveBeenCalled());
    fireEvent.click(screen.getByText("Pause"));
    await waitFor(() => expect(mocked.trainingPause).toHaveBeenCalled());
    fireEvent.click(screen.getByText("Finish"));
    await waitFor(() => expect(toasts()).toContain("Ride saved."));
    const saved = useToastStore.getState().toasts.find((t) => t.message === "Ride saved.");
    expect(saved?.link).toEqual({ label: "Open the ride", to: "/activity/new-ride" });
    expect(saved?.type).toBe("success");
    // The devices stay connected for the next ride (#429): no page is opened.
    expect(screen.queryByText("activity page")).toBeNull();
    expect(screen.getByRole("button", { name: /^Devices./ })).toBeTruthy();
  });

  describe("Space", () => {
    const space = (target: Element | Window = window, over = {}) => fireEvent.keyDown(target, { key: " ", code: "Space", ...over });
    const orders = () => [mocked.trainingPause.mock.calls.length, mocked.trainingResume.mock.calls.length];

    it("pauses the ride and rides on, once for a held key, and does not scroll the page", async () => {
      hook.live = live();
      const { again } = renderPage();
      expect(screen.getByText("Pause").getAttribute("aria-keyshortcuts")).toBe("Space");
      expect(screen.getByText("Pause").getAttribute("data-tip")).toBe("Space");
      // fireEvent: false when the page's own answer to the key was prevented.
      expect(space()).toBe(false);
      await waitFor(() => expect(orders()).toEqual([1, 0]));
      expect(space(window, { repeat: true })).toBe(false);
      space(window, { metaKey: true });
      await act(async () => {});
      expect(orders()).toEqual([1, 0]);
      hook.live = live({ phase: "paused" });
      again();
      space();
      await waitFor(() => expect(orders()).toEqual([1, 1]));
      hook.live = live();
      again();
      space();
      await waitFor(() => expect(orders()).toEqual([2, 1]));
    });

    it("pauses full screen too, once", async () => {
      hook.live = live({ sim: routeLive });
      renderPage();
      fireEvent.keyDown(window, { key: "f", code: "KeyF" });
      expect(space(screen.getByRole("region", { name: "Indoor ride" }))).toBe(false);
      await waitFor(() => expect(orders()).toEqual([1, 0]));
    });

    it("pauses nothing once the ride is being finished or discarded, though the phase is still the old one", async () => {
      for (const [button, order] of [["Finish", mocked.trainingFinish], ["Discard", mocked.trainingDiscard]] as const) {
        order.mockReturnValue(new Promise(() => {}) as never);
        confirmMock.mockResolvedValue(true);
        hook.live = live();
        const { unmount } = renderPage();
        fireEvent.click(screen.getByText(button));
        await waitFor(() => expect(screen.getByText<HTMLButtonElement>("Pause").disabled).toBe(true));
        expect(space(), button).toBe(true);
        unmount();
      }
      expect(orders()).toEqual([0, 0]);
    });

    it("has nothing to pause before the ride and while it is saved", async () => {
      for (const phase of ["pairing", "finishing"] as const) {
        hook.live = live({ phase });
        const { unmount } = renderPage();
        expect(space(), phase).toBe(true);
        unmount();
      }
      await act(async () => {});
      expect(orders()).toEqual([0, 0]);
    });

    it("presses the button reached by Tab, but not one clicked with the mouse", async () => {
      hook.live = live();
      renderPage();
      const lap = screen.getByText<HTMLButtonElement>("Lap");
      lap.focus();
      expect(space(lap)).toBe(true);
      // Pressed by the keyboard: it keeps the focus.
      fireEvent.click(lap, { detail: 0 });
      expect(document.activeElement).toBe(lap);
      fireEvent.click(lap, { detail: 1 });
      expect(document.activeElement).toBe(document.body);
      await act(async () => {});
      expect(orders()).toEqual([0, 0]);
      space(document.body);
      await waitFor(() => expect(orders()).toEqual([1, 0]));
    });

    it("leaves a question its Space", async () => {
      hook.live = live();
      renderPage();
      question.pending = { title: "Discard the ride?" };
      expect(space()).toBe(true);
      question.pending = null;
      await act(async () => {});
      expect(orders()).toEqual([0, 0]);
    });
  });

  it("does not pull the user back when the ride is saved after they left", async () => {
    let done: (f: { kind: "imported"; activity_id: string }) => void = () => {};
    mocked.trainingFinish.mockReturnValue(new Promise((resolve) => (done = resolve)));
    hook.live = live();
    renderPage();
    fireEvent.click(screen.getByText("Finish"));
    fireEvent.click(screen.getByText("go elsewhere"));
    expect(screen.getByText("elsewhere")).toBeTruthy();
    await act(async () => done({ kind: "imported", activity_id: "new-ride" }));
    expect(screen.getByText("elsewhere")).toBeTruthy();
    expect(screen.queryByText("activity page")).toBeNull();
    expect(toasts()).toContain("Ride saved.");
  });

  it("resumes a paused ride; no lap while paused", async () => {
    hook.live = live({ phase: "paused" });
    renderPage();
    expect(screen.getAllByText("Paused").length).toBeGreaterThan(0);
    expect((screen.getByText("Lap") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByText("Resume"));
    await waitFor(() => expect(mocked.trainingResume).toHaveBeenCalled());
  });

  it("discards after asking, and says why an order failed", async () => {
    hook.live = live();
    mocked.trainingLap.mockRejectedValue(commandError("training.none", "No trainer is connected"));
    renderPage();
    fireEvent.click(screen.getByText("Discard"));
    await waitFor(() => expect(mocked.trainingDiscard).toHaveBeenCalled());
    fireEvent.click(screen.getByText("Lap"));
    expect(await screen.findByText("No trainer is connected")).toBeTruthy();
  });

  it("does not carry a refused order of the last ride into the next (#429)", async () => {
    hook.live = live();
    mocked.trainingLap.mockRejectedValue(commandError("training.none", "No trainer is connected"));
    const page = renderPage();
    fireEvent.click(screen.getByText("Lap"));
    expect(await screen.findByText("No trainer is connected")).toBeTruthy();
    // The ride over, the devices connected: the screen pairs again.
    hook.live = live({ phase: "pairing", ride_s: 0, links: [link()] });
    page.again();
    expect(await screen.findByText("Start")).toBeTruthy();
    await waitFor(() => expect(screen.queryByText("No trainer is connected")).toBeNull());
    // A refused start is said while pairing, and stays said.
    mocked.trainingBegin.mockRejectedValue(commandError("vault.busy", "Another vault operation is already in progress"));
    fireEvent.click(screen.getByText("Start"));
    expect(await screen.findByText("Another vault operation is already in progress")).toBeTruthy();
    page.again();
    expect(screen.getByText("Another vault operation is already in progress")).toBeTruthy();
  });

  it("says a duplicate or an empty ride instead of opening it", async () => {
    hook.live = live();
    mocked.trainingFinish.mockResolvedValue({ kind: "duplicate", activity_id: null });
    renderPage();
    fireEvent.click(screen.getByText("Finish"));
    await waitFor(() => expect(toasts()).toContain("That ride is already in your library."));
    cleanup();
    // The one in the library: said once, linked, never "saved".
    useToastStore.setState({ toasts: [] });
    mocked.trainingFinish.mockResolvedValue({ kind: "duplicate", activity_id: "old-ride" });
    renderPage();
    fireEvent.click(screen.getByText("Finish"));
    await waitFor(() => expect(toasts()).toEqual(["That ride is already in your library."]));
    expect(useToastStore.getState().toasts[0].link).toEqual({ label: "Open the ride", to: "/activity/old-ride" });
    expect(screen.queryByText("activity page")).toBeNull();
    cleanup();
    mocked.trainingFinish.mockResolvedValue({ kind: "empty", activity_id: null });
    renderPage();
    fireEvent.click(screen.getByText("Finish"));
    await waitFor(() => expect(toasts()).toContain("Nothing was recorded, so no ride was saved."));
  });

  it("says a failed finish even though the ride ended first, and offers it with the devices connected", async () => {
    let fail: (e: unknown) => void = () => {};
    mocked.trainingFinish.mockReturnValue(new Promise((_, reject) => (fail = reject)));
    mocked.trainingDiscard.mockRejectedValue(commandError("training.none", "No trainer is connected"));
    hook.live = live();
    const page = renderPage();
    expect(screen.queryByText("Unfinished rides")).toBeNull();
    fireEvent.click(screen.getByText("Finish"));
    // The backend ends the ride and pairs on (#429) before it answers.
    hook.live = live({ phase: "pairing", ride_s: 0, links: [link()] });
    page.again();
    expect(await screen.findByText("Start")).toBeTruthy();
    mocked.trainingPending.mockResolvedValue([pending()]);
    await act(async () => fail(commandError("vault.locked", "The vault is locked — unlock it first")));
    await waitFor(() => expect(toasts()).toContain("The vault is locked — unlock it first"));
    expect(mocked.trainingPending.mock.calls.length).toBeGreaterThan(1);
    // The ride is offered while the devices stay connected.
    expect(await screen.findByText("Unfinished rides")).toBeTruthy();
    expect(screen.getByText("Start")).toBeTruthy();

    cleanup();
    hook.live = live();
    renderPage();
    fireEvent.click(screen.getByText("Discard"));
    await waitFor(() => expect(toasts()).toContain("No trainer is connected"));
  });

  it("shows dashes for what is not heard, and keeps a ride whose discard is called off", async () => {
    mocked.trainingFtp.mockResolvedValue(244);
    confirmMock.mockResolvedValue(false);
    hook.live = live({
      watts: null,
      power_from: null,
      trainer_watts: null,
      cadence_rpm: null,
      heart_rate: null,
      speed_kmh: null,
      links: [link({ state: "failed", problem: "other", detail: null })],
    });
    renderPage();
    for (const label of ["Power", "Cadence", "Heart rate", "Speed"]) {
      expect(screen.getByRole("group", { name: label }).textContent).toContain("--");
    }
    expect(screen.getByText("not available:")).toBeTruthy();
    expect(screen.queryByText(/Trainer:/)).toBeNull();
    fireEvent.click(screen.getByText("Discard"));
    await waitFor(() => expect(confirmMock).toHaveBeenCalled());
    expect(mocked.trainingDiscard).not.toHaveBeenCalled();
  });

  it("holds every order while the ride is being saved", () => {
    hook.live = live({ phase: "finishing" });
    renderPage();
    expect(screen.getByText(/Letting the trainer go/)).toBeTruthy();
    for (const label of ["Lap", "Pause", "Finish", "Discard"]) {
      expect((screen.getByText(label) as HTMLButtonElement).disabled).toBe(true);
    }
    expect(screen.queryByRole("region", { name: "ERG mode" })).toBeNull();
    expect(screen.queryByText(/refused to let go/)).toBeNull();
    cleanup();
    hook.live = live({ phase: "finishing", release_unconfirmed: true });
    renderPage();
    expect(screen.getByText(/refused to let go: another app may control it/)).toBeTruthy();
  });

  it("says a trainer cannot hold watts, with nothing to set (#292)", async () => {
    hook.live = live({ phase: "pairing", erg_unsupported: true });
    renderPage();
    expect(screen.getByText(/no ERG with it\. Ride free, or pick another trainer/)).toBeTruthy();
    expect(screen.queryByText("Hold a power")).toBeNull();
    cleanup();
    // Said on the ride: the brake let go if it was on, the workout's
    // steps still shown as a guide.
    const workout = {
      name: "SS",
      step: 0,
      steps: 2,
      elapsed_s: 60,
      total_s: 600,
      step_left_s: 240,
      free: false,
      cadence: null,
      next: null,
      cue: null,
      done: false,
    };
    hook.live = live({ erg_unsupported: true, erg: { target_w: 0, state: "releasing" }, workout });
    renderPage();
    expect(screen.getByText(/ERG is off, the ride is free/)).toBeTruthy();
    expect(screen.getByText("Letting the brake go…")).toBeTruthy();
    expect(screen.getByText("SS")).toBeTruthy();
    expect(screen.queryByLabelText("Target power")).toBeNull();
    expect(screen.queryByText("Hold a power")).toBeNull();
    // The workout still has a way out.
    fireEvent.click(screen.getByText("Stop the workout"));
    await waitFor(() => expect(mocked.trainingSetTarget).toHaveBeenLastCalledWith(null));
  });

  it("shows the brake being let go after riding free, ERG off", () => {
    hook.live = live({ erg: { target_w: 0, state: "releasing" } });
    renderPage();
    expect(screen.getByText("Letting the brake go…")).toBeTruthy();
    expect(screen.getByText("Hold a power")).toBeTruthy();
    expect(screen.queryByLabelText("Target power")).toBeNull();
  });

  it("centres the ERG panel, its text and the ride's controls (#325)", () => {
    const centred = (el: HTMLElement, by = "justify-center") => {
      const erg = screen.getByRole("region", { name: "ERG mode" });
      expect(erg.classList.contains("text-center")).toBe(true);
      expect(screen.getByText("ERG mode").parentElement!.classList.contains("justify-center")).toBe(true);
      expect(el.parentElement!.classList.contains(by)).toBe(true);
    };
    const workout = {
      name: "SS",
      step: 0,
      steps: 2,
      elapsed_s: 60,
      total_s: 600,
      step_left_s: 240,
      free: false,
      cadence: null,
      next: null,
      cue: null,
      done: false,
    };
    hook.live = live({ erg: { target_w: 150, state: "holding" }, heart_rate: 182, workout });
    renderPage();
    centred(screen.getByText("Finish"));
    // The workout's header too.
    expect(screen.getByText("SS").parentElement!.classList.contains("justify-center")).toBe(true);
    // A value's number large and its unit small, never broken apart.
    const value = screen.getByRole("group", { name: "Heart rate" }).querySelector(".whitespace-nowrap")!;
    expect(value.textContent).toBe("182 bpm");
    expect(value.querySelector(".text-sm")!.textContent).toBe("bpm");
    expect(screen.getByRole("group", { name: "Time" }).querySelector(".whitespace-nowrap .text-sm")).toBeNull();
    cleanup();
    // A trainer without ERG, before the ride: the same.
    hook.live = live({ phase: "pairing", erg_unsupported: true });
    renderPage();
    centred(screen.getByText("Start"), "items-center");
  });

  it("says whether ERG is held by the pedals' watts or the trainer's (#275)", () => {
    const erg = { target_w: 200, state: "holding" as const };
    hook.live = live({ erg, power_match: { state: "matching", trainer_target_w: 182 } });
    renderPage();
    expect(screen.getByText(/Held by the pedals' watts: the trainer is asked for 182/)).toBeTruthy();
    cleanup();
    hook.live = live({ erg, power_match: { state: "no_pedals", trainer_target_w: 200 } });
    renderPage();
    expect(screen.getByText("No power from the pedals: held by the trainer's own watts.")).toBeTruthy();
    cleanup();
    // Letting go after riding free: nothing is matched.
    hook.live = live({ erg: { target_w: 0, state: "releasing" }, power_match: { state: "matching", trainer_target_w: 0 } });
    renderPage();
    expect(screen.queryByText(/Held by the pedals' watts/)).toBeNull();
  });
});

describe("ERG on the ride (#274)", () => {
  it("is switched on at an easy effort from the FTP", async () => {
    hook.live = live({ phase: "pairing" });
    renderPage();
    await screen.findByText(/of FTP/); // the FTP is known
    fireEvent.click(screen.getByText("Hold a power"));
    await waitFor(() => expect(mocked.trainingSetTarget).toHaveBeenCalledWith(160));
  });

  it("steps the target, rides free, and says what the trainer does", async () => {
    hook.live = live({ erg: { target_w: 150, state: "holding" } });
    renderPage();
    expect(screen.getByLabelText("Target power").textContent).toContain("150 W");
    expect(screen.getByText("The trainer holds the target.")).toBeTruthy();
    // Two quick clicks before the screen shows the first back: +20.
    fireEvent.click(screen.getByLabelText("10 W more"));
    fireEvent.click(screen.getByLabelText("10 W more"));
    await waitFor(() => expect(mocked.trainingSetTarget).toHaveBeenLastCalledWith(170));
    fireEvent.click(screen.getByLabelText("10 W less"));
    await waitFor(() => expect(mocked.trainingSetTarget).toHaveBeenLastCalledWith(160));
    fireEvent.click(screen.getByText("Ride free"));
    await waitFor(() => expect(mocked.trainingSetTarget).toHaveBeenLastCalledWith(null));

    const says = {
      ready: /takes the target once you pedal/,
      no_cadence: /sends no cadence/,
      waiting: /Waiting for the trainer/,
      off_target: /Off the target/,
      low_cadence: /Cadence too low/,
      paused: /the brake is off\.$/,
    } as const;
    for (const [state, text] of Object.entries(says)) {
      cleanup();
      hook.live = live({ erg: { target_w: 150, state: state as keyof typeof says } });
      renderPage();
      expect(screen.getByText(text)).toBeTruthy();
    }
  });

  it("says why a target was refused, and follows the screen once it shows the target back", async () => {
    hook.live = live({ erg: { target_w: 150, state: "holding" } });
    mocked.trainingSetTarget.mockRejectedValue(commandError("training.none", "No trainer is connected"));
    const page = renderPage();
    fireEvent.click(screen.getByLabelText("10 W more"));
    expect(await screen.findByText("No trainer is connected")).toBeTruthy();
    // Refused: the next step starts from what the screen shows (150).
    mocked.trainingSetTarget.mockResolvedValue(undefined);
    fireEvent.click(screen.getByLabelText("10 W more"));
    await waitFor(() => expect(mocked.trainingSetTarget).toHaveBeenLastCalledWith(160));
    // Shown back: the next step starts there.
    hook.live = live({ erg: { target_w: 160, state: "holding" } });
    page.again();
    fireEvent.click(screen.getByLabelText("10 W more"));
    await waitFor(() => expect(mocked.trainingSetTarget).toHaveBeenLastCalledWith(170));
  });
});

function workoutFile(over: Partial<WorkoutFile> = {}): WorkoutFile {
  return {
    path: "ss.zwo",
    name: "Sweet spot",
    duration_s: 3600,
    profile: [
      { secs: 600, from: 0.4, to: 0.75, free: false, cadence: null },
      { secs: 2400, from: 0.9, to: 0.9, free: false, cadence: 90 },
      { secs: 600, from: 0, to: 0, free: true, cadence: null },
    ],
    notes: [],
    problem: null,
    ...over,
  };
}

function workoutLive(over: Partial<WorkoutLive> = {}): WorkoutLive {
  return {
    name: "Sweet spot",
    elapsed_s: 900,
    total_s: 3600,
    step: 1,
    steps: 5,
    step_left_s: 60,
    free: false,
    cadence: 90,
    next: { secs: 300, from_w: 150, to_w: 150 },
    cue: null,
    done: false,
    ...over,
  };
}

describe("A route (#366)", () => {
  /** #381: Start rides the route picked in the card — the route first,
   * then the ride; a refused route starts no ride. */
  it("rides the route picked when Start is pressed", async () => {
    const points = Array.from({ length: 5 }, (_, i) => ({ distance_m: i * 500, lat: 45 + i * 0.004, lon: 7, elevation_m: 100, grade_pct: 0 }));
    const preview = { name: "Loop", total_m: 2_000, has_elevation: true, simulated: false, points };
    const ride = { id: "r1", title: "Loop", start_time: "2026-07-01T08:00:00+02:00", sport_type: "ride" as const, distance_m: 2_000, elev_gain_m: 0, location_name: null };
    mocked.trainingCourseCandidates.mockResolvedValue([ride]);
    mocked.trainingCourse.mockResolvedValue(preview);
    mocked.trainingStartCourse.mockResolvedValue(undefined);
    useSimCourseStore.setState({ chosen: null, course: null, choosing: false });
    hook.live = live({ phase: "pairing", ride_s: 0, links: [link()] });
    const pick = async () => {
      fireEvent.click(await screen.findByRole("button", { name: /Loop/ }));
      expect(await screen.findByText("Start rides this route.")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Ride this route" })).toBeNull();
      await waitFor(() => expect(useSimCourseStore.getState().chosen).not.toBeNull());
    };
    renderPage();
    await pick();
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(mocked.trainingBegin).toHaveBeenCalledTimes(1));
    expect(mocked.trainingStartCourse).toHaveBeenCalledWith({ kind: "activity", id: "r1" }, false, 0, 2_000, null);
    expect(mocked.trainingStartCourse.mock.invocationCallOrder[0]).toBeLessThan(mocked.trainingBegin.mock.invocationCallOrder[0]);
    expect(useSimCourseStore.getState().course).toEqual({ preview, start: 0, finish: 2_000 });
    cleanup();

    // Turned round (#491), Start rides it the other way.
    mocked.trainingBegin.mockClear();
    renderPage();
    await pick();
    fireEvent.click(screen.getByRole("switch", { name: "In the opposite direction" }));
    await waitFor(() => expect(useSimCourseStore.getState().chosen).toMatchObject({ reversed: true }));
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(mocked.trainingBegin).toHaveBeenCalledTimes(1));
    expect(mocked.trainingStartCourse).toHaveBeenLastCalledWith({ kind: "activity", id: "r1" }, true, 0, 2_000, null);
    cleanup();

    // Refused: no ride, and why.
    mocked.trainingBegin.mockClear();
    mocked.trainingStartCourse.mockRejectedValue(commandError("course.noTrack", "This has no track to ride"));
    renderPage();
    await pick();
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    expect(await screen.findByText("This has no track to ride")).toBeTruthy();
    expect(mocked.trainingBegin).not.toHaveBeenCalled();
    cleanup();

    // A route picked and still loading: Start waits.
    let answer: (p: typeof preview) => void = () => {};
    mocked.trainingCourse.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: /Loop/ }));
    await waitFor(() => expect((screen.getByRole("button", { name: "Start" }) as HTMLButtonElement).disabled).toBe(true));
    await act(async () => answer(preview));
    await waitFor(() => expect((screen.getByRole("button", { name: "Start" }) as HTMLButtonElement).disabled).toBe(false));
    cleanup();

    // Nothing picked: Start is the plain start.
    mocked.trainingStartCourse.mockClear();
    renderPage();
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(mocked.trainingBegin).toHaveBeenCalledTimes(1));
    expect(mocked.trainingStartCourse).not.toHaveBeenCalled();
  });

  it("offers a route only while nothing else drives the trainer", async () => {
    hook.live = live();
    const { again } = renderPage();
    expect(await screen.findByRole("region", { name: "Ride a route" })).toBeTruthy();
    hook.live = live({ erg: { target_w: 200, state: "holding" } });
    again();
    expect(screen.queryByRole("region", { name: "Ride a route" })).toBeNull();
  });

  it("shows the route under way in place of ERG and the workouts", () => {
    hook.live = live({ sim: routeLive });
    renderPage();
    expect(screen.getByRole("region", { name: "Route" })).toBeTruthy();
    expect(screen.getByText("3.80 km")).toBeTruthy();
    expect(screen.queryByText("Hold a power")).toBeNull();
    expect(screen.queryByRole("region", { name: "Workouts" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Ride a route" })).toBeNull();
  });

  it("gives the world's rider the ride's cadence, and the power as a share of the FTP, in the panel and full screen (#435, #562)", async () => {
    // The generated world chosen, a course under way.
    useRideViewStore.setState({ view3d: true, world: true });
    const points = [0, 1_000, 2_000].map((d) => ({ distance_m: d, lat: 45 + d / 111_320, lon: 7, elevation_m: 100, grade_pct: 0 }));
    useSimCourseStore.setState({ course: { preview: { name: "Col", total_m: 2_000, has_elevation: true, simulated: false, points }, start: 0, finish: 2_000 } });
    hook.live = live({ sim: routeLive, cadence_rpm: 93, watts: 366, trainer_watts: 300 });
    const { again } = renderPage();
    const inPanel = await screen.findByTestId("world");
    expect(inPanel.dataset.cadence).toBe("93");
    expect(inPanel.dataset.fill).toBe("false");
    // The power the ride counts, not the trainer's own beside it; once the FTP has come.
    await vi.waitFor(() => expect(screen.getByTestId("world").dataset.effort).toBe("1.5"));
    hook.live = live({ sim: routeLive, cadence_rpm: null, watts: null });
    again();
    expect(screen.getByTestId("world").dataset.cadence).toBe("null");
    expect(screen.getByTestId("world").dataset.effort).toBe("null");
    hook.live = live({ sim: routeLive, cadence_rpm: 71, watts: 183 });
    act(() => useRideViewStore.setState({ fullscreen: true }));
    again();
    const full = await screen.findByTestId("world");
    expect(full.dataset.fill).toBe("true");
    expect(full.dataset.cadence).toBe("71");
    await vi.waitFor(() => expect(screen.getByTestId("world").dataset.effort).toBe("0.75"));
    act(() => useRideViewStore.setState({ fullscreen: false, view3d: false, world: false }));
    useSimCourseStore.setState({ course: null });
  });

  it("fills the screen while a route is ridden, and gives it back when it is left or the route ends (#408)", () => {
    hook.live = live({ sim: routeLive });
    const { again } = renderPage();
    const full = () => screen.queryByRole("region", { name: "Indoor ride" });
    // The window is the rider's until they ask.
    expect(win.setSimpleFullscreen).not.toHaveBeenCalled();
    expect(full()).toBeNull();
    fireEvent.keyDown(window, { key: "f", code: "KeyF" });
    expect(full()).toBeTruthy();
    expect(win.setSimpleFullscreen.mock.calls).toEqual([[true]]);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(full()).toBeNull();
    expect(win.setSimpleFullscreen.mock.calls).toEqual([[true], [false]]);
    // The route ends under it: back to the panel, and the next one starts there.
    fireEvent.keyDown(window, { key: "f", code: "KeyF" });
    hook.live = live();
    again();
    expect(full()).toBeNull();
    expect(win.setSimpleFullscreen.mock.calls.slice(2)).toEqual([[true], [false]]);
    expect(useRideViewStore.getState().fullscreen).toBe(false);
  });

  it("leaves the window alone when the page is left without full screen (#408)", () => {
    hook.live = live({ sim: routeLive });
    renderPage();
    fireEvent.click(screen.getByText("go elsewhere"));
    expect(win.setSimpleFullscreen).not.toHaveBeenCalled();
  });

  it("gives the screen back when the ride is being saved, and when the page is left (#408)", () => {
    hook.live = live({ sim: routeLive });
    const { again } = renderPage();
    const full = () => screen.queryByRole("region", { name: "Indoor ride" });
    const panel = () => screen.getByRole("region", { name: "Route" }).parentElement!;
    const header = () => corner().closest(".sticky") as HTMLElement;
    expect([panel().inert, header().inert]).toEqual([false, false]);
    fireEvent.keyDown(window, { key: "f", code: "KeyF" });
    // What is covered takes no Tab.
    expect([panel().inert, header().inert]).toEqual([true, true]);
    hook.live = live({ sim: routeLive, phase: "finishing" });
    again();
    expect(full()).toBeNull();
    expect(useRideViewStore.getState().fullscreen).toBe(false);
    expect(win.setSimpleFullscreen.mock.calls).toEqual([[true], [false]]);

    hook.live = live({ sim: routeLive });
    again();
    fireEvent.keyDown(window, { key: "f", code: "KeyF" });
    fireEvent.click(screen.getByText("go elsewhere"));
    expect(win.setSimpleFullscreen.mock.calls.slice(2)).toEqual([[true], [false]]);
    expect(useRideViewStore.getState().fullscreen).toBe(false);
  });
});

describe("Workouts (#276)", () => {
  it("picks a folder, lists what is in it, and starts one", async () => {
    hook.live = live({ phase: "pairing" });
    renderPage();
    // Where Zwift keeps its own is behind the title's "i".
    expect((await screen.findByRole("note", { name: /Zwift keeps its own in/ })).parentElement?.textContent).toBe("Workouts");
    // Called off: nothing changes.
    dialog.open.mockResolvedValue(null);
    fireEvent.click(screen.getByText("Choose a workouts folder"));
    await waitFor(() => expect(dialog.open).toHaveBeenCalledWith({ directory: true, multiple: false, title: "Folder with .zwo workouts" }));
    expect(mocked.trainingSetWorkoutsDir).not.toHaveBeenCalled();

    mocked.trainingWorkouts.mockResolvedValue({
      dir: "/Users/me/Workouts",
      missing: false,
      workouts: [
        workoutFile({
          notes: [
            { kind: "unknown", element: "Mystery" },
            { kind: "ridden_free", element: "MaxEffort" },
            { kind: "bad_value", element: "Ramp" },
            { kind: "distance_cue" },
            { kind: "cue_outside" },
          ],
        }),
        workoutFile({ path: "run.zwo", name: "Tempo run", problem: { kind: "run" }, profile: [] }),
      ],
    });
    dialog.open.mockResolvedValue("/Users/me/Workouts");
    fireEvent.click(screen.getByText("Choose a workouts folder"));
    await waitFor(() => expect(mocked.trainingSetWorkoutsDir).toHaveBeenCalledWith("/Users/me/Workouts"));
    const list = await screen.findByRole("region", { name: "Workouts" });
    expect(list.textContent).toContain("/Users/me/Workouts");
    expect(screen.getByText("Change folder")).toBeTruthy();
    // Still there with a folder picked: "Change folder" needs it as much.
    expect(screen.getByRole("note", { name: /Zwift keeps its own in/ })).toBeTruthy();
    expect(
      screen.getByText(
        "1:00:00 · Mystery skipped · MaxEffort ridden free · a Ramp with a wrong value skipped · messages placed by distance skipped · messages past the end of their interval skipped",
      ),
    ).toBeTruthy();
    expect(screen.getByText("A running workout: only rides are supported")).toBeTruthy();
    expect(list.querySelectorAll("polygon")).toHaveLength(3);
    expect(screen.getAllByText("Ride it")).toHaveLength(1);
    fireEvent.click(screen.getByText("Ride it"));
    await waitFor(() => expect(mocked.trainingStartWorkout).toHaveBeenCalledWith("ss.zwo"));
    // Refused: said under the list.
    mocked.trainingStartWorkout.mockRejectedValue(commandError("training.noSuchWorkout", "That workout is not in the folder"));
    fireEvent.click(screen.getByText("Ride it"));
    expect(await screen.findByText("That workout is not in the folder")).toBeTruthy();
  });

  it("says why a file cannot be ridden, an empty folder, and no FTP", async () => {
    const problems = [
      [{ kind: "unreadable", detail: "<workout> is never closed" }, "Cannot be read: <workout> is never closed"],
      [{ kind: "not_a_workout" }, "Not a workout file"],
      [{ kind: "empty" }, "Nothing in it can be ridden"],
      [{ kind: "too_big" }, "Too large for a workout file"],
      [{ kind: "distance" }, "Its intervals are in metres: only workouts by time are supported"],
      [{ kind: "too_long" }, "Longer than a day, or more intervals than a workout has"],
    ] as const;
    mocked.trainingWorkouts.mockResolvedValue({
      dir: "/w",
      missing: false,
      workouts: problems.map(([problem], i) => workoutFile({ path: `${i}.zwo`, problem, profile: [] })),
    });
    hook.live = live();
    renderPage();
    for (const [, text] of problems) {
      expect(await screen.findByText(text)).toBeTruthy();
    }
    expect(screen.queryByText("Ride it")).toBeNull();

    cleanup();
    mocked.trainingWorkouts.mockResolvedValue({ dir: "/w", missing: false, workouts: [] });
    renderPage();
    expect(await screen.findByText("No .zwo workouts in this folder.")).toBeTruthy();

    cleanup();
    mocked.trainingWorkouts.mockResolvedValue({ dir: "/w", missing: true, workouts: [] });
    renderPage();
    expect(await screen.findByText("The folder is gone: choose it again, or another.")).toBeTruthy();
    expect(screen.queryByText("No .zwo workouts in this folder.")).toBeNull();

    cleanup();
    mocked.trainingFtp.mockResolvedValue(null);
    mocked.trainingWorkouts.mockResolvedValue({ dir: "/w", missing: false, workouts: [workoutFile()] });
    renderPage();
    expect(await screen.findByText(/none was found in your rides yet/)).toBeTruthy();
    expect((screen.getByText("Ride it") as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows where the workout is, what comes next, and stops it", async () => {
    mocked.trainingWorkouts.mockResolvedValue({ dir: "/w", missing: false, workouts: [workoutFile()] });
    hook.live = live({ erg: { target_w: 220, state: "holding" }, workout: workoutLive({ cue: "Settle in" }) });
    const page = renderPage();
    const erg = screen.getByRole("region", { name: "ERG mode" });
    expect(screen.getByLabelText("Target power").textContent).toContain("220 W");
    expect(erg.textContent).toContain("Sweet spot");
    expect(erg.textContent).toContain("15:00 of 1:00:00");
    expect(erg.textContent).toContain("Interval 2 of 5 · 1:00 left · cadence 90 rpm");
    expect(erg.textContent).toContain("Next: 150 W for 5:00");
    expect(screen.getByText("Settle in")).toBeTruthy();
    expect(screen.queryByLabelText("10 W more")).toBeNull();
    expect(screen.queryByRole("region", { name: "Workouts" })).toBeNull();
    fireEvent.click(screen.getByText("Stop the workout"));
    await waitFor(() => expect(mocked.trainingSetTarget).toHaveBeenCalledWith(null));

    const next = [
      [{ secs: 120, from_w: 150, to_w: 250 }, "Next: 150 W to 250 W over 2:00"],
      [{ secs: 300, from_w: 0, to_w: 0 }, "Next: ride free for 5:00"],
      [null, "The last interval."],
    ] as const;
    for (const [step, text] of next) {
      hook.live = live({ erg: { target_w: 220, state: "holding" }, workout: workoutLive({ next: step, cadence: null }) });
      page.again();
      expect(screen.getByText(text)).toBeTruthy();
    }
    // A free stretch: no target, the workout goes on.
    hook.live = live({ erg: null, workout: workoutLive({ free: true }) });
    page.again();
    expect(screen.getByLabelText("Target power").textContent).toBe("Free ride");
    expect(screen.queryByText("Hold a power")).toBeNull();
    // Over: riding free, the list again.
    hook.live = live({ erg: null, workout: workoutLive({ done: true, step: 5 }) });
    page.again();
    expect(screen.getByText("Sweet spot is over: riding free.")).toBeTruthy();
    expect(screen.getByText("Hold a power")).toBeTruthy();
    expect(await screen.findByRole("region", { name: "Workouts" })).toBeTruthy();
  });
});

describe("Training opened from an activity's page (#487)", () => {
  const strict = () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const tree = () => (
      <StrictMode>
        <QueryClientProvider client={qc}>
          <MemoryRouter initialEntries={["/training"]}>
            <Routes>
              <Route path="/training" element={<Training />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>
      </StrictMode>
    );
    const view = render(tree());
    return () => view.rerender(tree());
  };

  it("opens the picker on the course asked for once the session is known, in a development build too", async () => {
    mocked.trainingCourse.mockResolvedValue({ name: "Loop", total_m: 2_000, has_elevation: true, simulated: false, points: [0, 1, 2, 3, 4].map((i) => ({ distance_m: i * 500, lat: 45 + i * 0.004, lon: 7, elevation_m: 100, grade_pct: 0 })) });
    useSimCourseStore.setState({ asked: { kind: "activity", id: "r7" } });
    // Whether a session runs is not known at first: no picker yet, and the course asked for waits.
    hook.live = undefined;
    const again = strict();
    expect(useSimCourseStore.getState().asked).toEqual({ kind: "activity", id: "r7" });
    hook.live = null;
    again();
    await waitFor(() => expect(mocked.trainingCourse).toHaveBeenCalledWith({ kind: "activity", id: "r7" }, false));
    expect(mocked.trainingCourseCandidates).not.toHaveBeenCalled();
    expect(screen.queryByRole("searchbox")).toBeNull();
    // Taken once.
    expect(useSimCourseStore.getState().asked).toBeNull();
  });

  it("does not keep a course asked for that no picker took: a ride was going on", () => {
    useSimCourseStore.setState({ asked: { kind: "activity", id: "r7" } });
    hook.live = live({ phase: "riding", erg: { target_w: 150, state: "ready" } });
    renderPage();
    expect(screen.queryByRole("region", { name: "Ride a route" })).toBeNull();
    expect(useSimCourseStore.getState().asked).toBeNull();
  });
});
