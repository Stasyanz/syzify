// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Activity, ActivityDetail, MultisportLeg, TrackPointColumns } from "../lib/types";

vi.mock("../lib/tauri", () => ({
  api: {
    getActivityDetail: vi.fn(),
    getAdjacentActivities: vi.fn(),
    listGear: vi.fn(),
    getActivityRecordBadges: vi.fn(),
    exportActivityGpx: vi.fn(),
    exportActivityFit: vi.fn(),
    unmergeTriathlon: vi.fn(),
    updateActivity: vi.fn(),
  },
  isTauri: () => false,
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: vi.fn() }));
vi.mock("../lib/activityInvalidation", () => ({ invalidateActivityData: vi.fn() }));
// The page's panels each have tests of their own; here only the page's own
// handlers matter, so the heavy children render nothing.
// The map renders nothing but keeps what the page hands it (#413).
const routeMap = vi.hoisted(() => ({ props: [] as Record<string, unknown>[] }));
vi.mock("../components/activity/RouteMap", () => ({
  RouteMap: (p: Record<string, unknown>) => {
    routeMap.props.push(p);
    return null;
  },
}));
vi.mock("../components/activity/ChartPanel", () => ({ ChartPanel: () => null }));
vi.mock("../components/activity/SegmentEffortsPanel", () => ({ SegmentEffortsPanel: () => null }));
vi.mock("../components/activity/PowerCurvePanel", () => ({ PowerCurvePanel: () => null }));
vi.mock("../components/activity/DynamicsZonesRow", () => ({ DynamicsZonesRow: () => null, zonesFiller: () => null }));
vi.mock("../components/activity/MultisportLegs", () => ({ MultisportLegs: () => null }));
vi.mock("../components/activity/LapsTable", () => ({ LapsTable: () => null }));
vi.mock("../components/activity/EditActivityModal", () => ({ EditActivityModal: () => null }));
vi.mock("../components/activity/FtpMismatchHint", () => ({ FtpMismatchHint: () => null }));
vi.mock("../components/activity/DeviceChip", () => ({ DeviceChip: () => null }));
vi.mock("../components/activity/GearChip", () => ({ GearChip: () => null, gearChipVisible: () => false }));
vi.mock("../components/activity/PhotoGallery", () => ({ PhotoGallery: () => null }));
vi.mock("../components/activity/ShareModal", () => ({ ShareModal: () => null }));
vi.mock("../components/activity/SummaryPanel", () => ({ SummaryPanel: () => null }));
vi.mock("../components/plugins/PluginContributions", () => ({ PluginContributions: () => null }));
// The title editor is reduced to one button that saves a new title — or,
// with `titleEditor.real`, is the real one.
const titleEditor = vi.hoisted(() => ({ real: false }));
vi.mock("../components/activity/InlineTitle", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../components/activity/InlineTitle")>();
  return {
    InlineTitle: ({ title, onSave }: { title: string; onSave: (t: string) => void }) =>
      titleEditor.real ? (
        <actual.InlineTitle title={title} onSave={onSave} />
      ) : (
        <button data-title={title} onClick={() => onSave("Renamed")}>rename</button>
      ),
  };
});

import { api } from "../lib/tauri";
import { save } from "@tauri-apps/plugin-dialog";
import { useToastStore } from "../stores/toastStore";
import { ActivityDetailPage } from "./ActivityDetail";
import { RideCourse } from "../components/activity/RideCourse";
import { useLanguageStore } from "../lib/i18n";
import { commandError } from "../test/commandError";

afterEach(cleanup);

const columns = (): TrackPointColumns =>
  ({
    t: [], lat: [], lon: [], altitude_m: [], speed_mps: [], hr: [], cadence: [], power_w: [],
    temperature_c: [], vertical_oscillation_mm: [], stance_time_ms: [], stance_time_percent: [],
    step_length_mm: [], grade_percent: [], distance_m: [], left_right_balance: [],
    left_torque_effectiveness: [], right_torque_effectiveness: [], left_pedal_smoothness: [],
    right_pedal_smoothness: [], teleported: [], gap_bridged: [],
  }) as unknown as TrackPointColumns;

const leg = (over: Partial<MultisportLeg>): MultisportLeg =>
  ({
    id: 1, activity_id: "tri", leg_number: 1, sport_type: "swim", is_transition: false,
    start_time: null, total_distance_m: null, total_timer_time_s: null, total_elapsed_time_s: null,
    avg_speed_mps: null, avg_hr: null, max_hr: null, total_ascent_m: null, total_calories: null,
    source_activity_id: null, ...over,
  }) as MultisportLeg;

function detail(over: Partial<ActivityDetail> = {}): ActivityDetail {
  const activity = {
    id: "tri", start_time: "2026-07-15T18:00:00+03:00", timezone_offset: 180, sport_type: "triathlon",
    title: "Triathlon", notes: null, distance_m: 30000, duration_s: 5400, elev_gain_m: 100,
    elev_loss_m: 100, avg_speed_mps: 5.5, max_speed_mps: 12, avg_hr: 150, max_hr: 180, avg_cadence: null,
    calories: null, location_name: null, start_lat: null, start_lon: null, source_device: null,
    parent_id: null, gear_id: null, threshold_power_w: null, profile_name: null,
  } as unknown as Activity;
  return {
    activity, trackpoints: columns(), gear_id: null, is_multisport: true, has_fit: false, laps: [], legs: [],
    lengths: [], sets: [], time_in_zones: [], hrv_samples: [], recent_power: [], ...over,
  };
}

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={["/activity/tri"]}>
        <Routes>
          <Route path="/activity/:id" element={<ActivityDetailPage />} />
          <Route path="/library" element={<div>Library</div>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const lastToast = () => useToastStore.getState().toasts.slice(-1)[0];

beforeEach(() => {
  useToastStore.setState({ toasts: [] });
  vi.mocked(api.getAdjacentActivities).mockResolvedValue({ prev_id: null, next_id: null });
  vi.mocked(api.listGear).mockResolvedValue([]);
  vi.mocked(api.getActivityRecordBadges).mockResolvedValue([]);
});

describe("ActivityDetailPage's map (#413)", () => {
  it("hands the map the file's creator, so a ride the app recorded is drawn on the ground", async () => {
    routeMap.props.length = 0;
    const base = detail();
    vi.mocked(api.getActivityDetail).mockResolvedValue(
      detail({
        is_multisport: false,
        activity: { ...base.activity, sport_type: "virtual_ride", title: "Route", source_device: "Syzify" } as Activity,
      }),
    );
    renderPage();
    await waitFor(() => expect(routeMap.props.length).toBeGreaterThan(0));
    const last = routeMap.props[routeMap.props.length - 1];
    expect(last.sport).toBe("virtual_ride");
    expect(last.sourceDevice).toBe("Syzify");
  });
});

describe("ActivityDetailPage in the interface language (#232)", () => {
  it("dates the activity in Russian, short in the meta line and long in its tooltip", async () => {
    useLanguageStore.getState().setPref("ru");
    try {
      vi.mocked(api.getActivityDetail).mockResolvedValue(detail());
      renderPage();
      // 18:00 at +03:00 is 15 July wherever the test runs from UTC−12 to +6.
      // A 24-hour clock: no AM/PM whatever the system's region.
      const meta = await screen.findByText(/^ср, 15 июл\. 2026 г\. · \d{1,2}:\d\d$/);
      expect(meta.getAttribute("title")).toMatch(/^среда, 15 июля 2026 г\. в \d{1,2}:\d\d$/);
    } finally {
      useLanguageStore.getState().setPref("system");
    }
  });

  /** #233: an untitled activity of a sport the app does not know is named
   * by the dictionaries' word, not an English "Activity". */
  it("names an untitled activity of an unknown sport in the language", async () => {
    useLanguageStore.getState().setPref("ru");
    try {
      vi.mocked(api.getActivityDetail).mockResolvedValue(
        detail({ is_multisport: false, activity: { ...detail().activity, sport_type: "kitesurf", title: null } }),
      );
      vi.mocked(api.getActivityRecordBadges).mockResolvedValue([
        { kind: "distance", all_time: true },
        { kind: "duration", all_time: false },
      ]);
      renderPage();
      expect((await screen.findByText("rename")).getAttribute("data-title")).toBe("Тренировка");
      // The badges say the record and the sport in the language (#234).
      await waitFor(() => expect(document.querySelectorAll(".badge-pill")).toHaveLength(2));
      const tips = Array.from(document.querySelectorAll(".badge-pill"), (b) => b.getAttribute("data-tip"));
      expect(tips).toEqual([
        "Самая длинная дистанция · рекорд за всё время (Тренировка)",
        "Самая долгая тренировка · личный рекорд (Тренировка)",
      ]);
    } finally {
      useLanguageStore.getState().setPref("system");
    }
  });
});

describe("ActivityDetailPage in Russian (#234)", () => {
  afterEach(() => useLanguageStore.getState().setPref("system"));

  const single = (over: Partial<Activity>) =>
    detail({ is_multisport: false, activity: { ...detail().activity, ...over } });
  const tips = () => Array.from(document.querySelectorAll(".badge-pill"), (b) => b.getAttribute("data-tip"));

  it("names a run's records — the climb and the pace", async () => {
    useLanguageStore.getState().setPref("ru");
    vi.mocked(api.getActivityDetail).mockResolvedValue(single({ sport_type: "run" }));
    vi.mocked(api.getActivityRecordBadges).mockResolvedValue([
      { kind: "elevation", all_time: true },
      { kind: "pace", all_time: false },
    ]);
    renderPage();
    await waitFor(() => expect(tips()).toHaveLength(2));
    expect(tips()).toEqual([
      "Наибольший набор высоты · рекорд за всё время (Бег)",
      "Самый быстрый темп · личный рекорд (Бег)",
    ]);
  });

  it("names a ride's fastest as its speed", async () => {
    useLanguageStore.getState().setPref("ru");
    vi.mocked(api.getActivityDetail).mockResolvedValue(single({ sport_type: "ride" }));
    vi.mocked(api.getActivityRecordBadges).mockResolvedValue([{ kind: "pace", all_time: true }]);
    renderPage();
    await waitFor(() => expect(tips()).toEqual(["Самая высокая скорость · рекорд за всё время (Велосипед)"]));
  });

  it("titles the header's controls", async () => {
    useLanguageStore.getState().setPref("ru");
    vi.mocked(api.getActivityDetail).mockResolvedValue(single({ sport_type: "ride" }));
    renderPage();
    await screen.findByText("rename");
    for (const label of ["Предыдущая тренировка", "Следующая тренировка", "Изменить", "Поделиться", "Экспорт"]) {
      screen.getByLabelText(label);
    }
    expect(screen.getByLabelText("Предыдущая тренировка").getAttribute("data-tip")).toBe("Предыдущая тренировка (←)");
    expect(document.querySelector('[title="Назад в библиотеку (Esc)"]')).not.toBeNull();
  });

  it("links a leg to its event, by the event's title or the plain word", async () => {
    useLanguageStore.getState().setPref("ru");
    const legOf = single({ id: "leg", sport_type: "swim", parent_id: "event" } as Partial<Activity>);
    vi.mocked(api.getActivityDetail).mockImplementation(async (id: string) =>
      id === "event" ? detail({ activity: { ...detail().activity, id: "event", title: "Ironman" } }) : legOf,
    );
    renderPage();
    const link = await screen.findByText("Ironman");
    expect(link.closest("button")!.getAttribute("data-tip")).toBe(
      "Открыть мультиспортивное событие, к которому относится этот этап",
    );
    cleanup();
    vi.mocked(api.getActivityDetail).mockImplementation(async (id: string) =>
      id === "event" ? detail({ activity: { ...detail().activity, id: "event", title: null } }) : legOf,
    );
    renderPage();
    await screen.findByText("Мультиспорт");
  });

  it("heads the page and the leg's link with a generated title in Russian, a typed one as it is (#240)", async () => {
    useLanguageStore.getState().setPref("ru");
    // The merged event, by the title the merge gives it.
    vi.mocked(api.getActivityDetail).mockResolvedValue(detail());
    renderPage();
    expect((await screen.findByText("rename")).getAttribute("data-title")).toBe("Триатлон");
    cleanup();

    // A FIT triathlon, by its part of the day.
    vi.mocked(api.getActivityDetail).mockResolvedValue(
      detail({ activity: { ...detail().activity, title: "Morning Triathlon" } }),
    );
    renderPage();
    expect((await screen.findByText("rename")).getAttribute("data-title")).toBe("Утренний триатлон");
    cleanup();

    vi.mocked(api.getActivityDetail).mockResolvedValue(
      detail({ activity: { ...detail().activity, title: "Morning Run 2" } }),
    );
    renderPage();
    expect((await screen.findByText("rename")).getAttribute("data-title")).toBe("Morning Run 2");
    cleanup();

    const legOf = single({ id: "leg", sport_type: "swim", parent_id: "event", title: "Night Swim" } as Partial<Activity>);
    vi.mocked(api.getActivityDetail).mockImplementation(async (id: string) =>
      id === "event" ? detail({ activity: { ...detail().activity, id: "event" } }) : legOf,
    );
    renderPage();
    await screen.findByText("Триатлон");
    expect(screen.getByText("rename").getAttribute("data-title")).toBe("Ночной заплыв");
  });

  it("edits a generated title from its Russian text and writes it only when changed (#240)", async () => {
    useLanguageStore.getState().setPref("ru");
    titleEditor.real = true;
    try {
      vi.mocked(api.updateActivity).mockReset().mockResolvedValue(undefined as never);
      vi.mocked(api.getActivityDetail).mockResolvedValue(
        detail({ activity: { ...detail().activity, title: "Evening Triathlon" } }),
      );
      renderPage();
      const heading = await screen.findByRole("heading", { level: 1 });
      expect(heading.textContent).toBe("Вечерний триатлон");

      // Enter on the untouched text: the stored English stays.
      fireEvent.click(heading);
      let input = screen.getByLabelText("Название тренировки") as HTMLInputElement;
      expect(input.value).toBe("Вечерний триатлон");
      fireEvent.keyDown(input, { key: "Enter" });
      // Blur on it: nothing either.
      fireEvent.click(screen.getByRole("heading", { level: 1 }));
      input = screen.getByLabelText("Название тренировки") as HTMLInputElement;
      fireEvent.blur(input);
      expect(api.updateActivity).not.toHaveBeenCalled();

      // An edit is written as typed.
      fireEvent.click(screen.getByRole("heading", { level: 1 }));
      input = screen.getByLabelText("Название тренировки") as HTMLInputElement;
      fireEvent.change(input, { target: { value: "Вечерний триатлон в Аланье" } });
      fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() =>
        expect(api.updateActivity).toHaveBeenCalledWith("tri", { title: "Вечерний триатлон в Аланье" }),
      );
      expect(api.updateActivity).toHaveBeenCalledTimes(1);
    } finally {
      titleEditor.real = false;
    }
  });
});

describe("ActivityDetailPage's export menu (#447)", () => {
  const ride = (hasFit: boolean) =>
    detail({ is_multisport: false, has_fit: hasFit, activity: { ...detail().activity, sport_type: "virtual_ride" } });
  const items = async () => {
    fireEvent.click(await screen.findByLabelText("Export"));
    return screen.getAllByRole("menuitem");
  };
  const pick = async (label: RegExp) => fireEvent.click((await items()).find((i) => label.test(i.textContent ?? ""))!);

  it("offers the original FIT only when one is stored, and writes it where asked", async () => {
    vi.mocked(api.getActivityDetail).mockResolvedValue(ride(false));
    const first = renderPage();
    expect((await items()).map((i) => i.textContent)).toEqual([
      expect.stringMatching(/^GPX/),
      expect.stringMatching(/^GPX with privacy zone/),
    ]);
    first.unmount();

    vi.mocked(api.getActivityDetail).mockResolvedValue(ride(true));
    vi.mocked(save).mockResolvedValue("/out/ride.fit");
    vi.mocked(api.exportActivityFit).mockResolvedValue(undefined);
    renderPage();
    await pick(/^Original FIT/);
    await waitFor(() => expect(api.exportActivityFit).toHaveBeenCalledWith("tri", "/out/ride.fit"));
    expect(save).toHaveBeenLastCalledWith({
      defaultPath: "2026-07-15_virtual_ride.fit",
      filters: [{ name: "FIT", extensions: ["fit"] }],
    });
    expect(lastToast()).toBeUndefined();
  });

  it("names a plain GPX export without the private suffix", async () => {
    vi.mocked(api.getActivityDetail).mockResolvedValue(ride(false));
    vi.mocked(save).mockResolvedValue("/out/ride.gpx");
    vi.mocked(api.exportActivityGpx).mockResolvedValue(undefined);
    renderPage();
    await pick(/^GPXFull track/);
    await waitFor(() => expect(api.exportActivityGpx).toHaveBeenCalledWith("tri", "/out/ride.gpx", undefined));
    expect(save).toHaveBeenLastCalledWith({
      defaultPath: "2026-07-15_virtual_ride.gpx",
      filters: [{ name: "GPX", extensions: ["gpx"] }],
    });
  });

  it("writes nothing when the save dialog is cancelled", async () => {
    vi.mocked(api.getActivityDetail).mockResolvedValue(ride(true));
    vi.mocked(save).mockClear().mockResolvedValue(null);
    vi.mocked(api.exportActivityFit).mockClear();
    renderPage();
    await pick(/^Original FIT/);
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(api.exportActivityFit).not.toHaveBeenCalled();
  });

  it("says why an export failed, GPX or FIT, and lets another one start", async () => {
    vi.mocked(api.getActivityDetail).mockResolvedValue(ride(true));
    vi.mocked(save).mockResolvedValueOnce("/out/a.fit").mockResolvedValueOnce("/out/a_private.gpx");
    vi.mocked(api.exportActivityFit).mockRejectedValue(commandError("vault.locked", "The vault is locked — unlock it first"));
    vi.mocked(api.exportActivityGpx).mockRejectedValue(commandError(null, "disk full"));
    renderPage();
    await pick(/^Original FIT/);
    await waitFor(() => expect(lastToast()).toMatchObject({ type: "error", message: "The vault is locked — unlock it first" }));
    await waitFor(() => expect(screen.getByLabelText("Export").hasAttribute("disabled")).toBe(false));
    await pick(/^GPX with privacy zone/);
    await waitFor(() => expect(lastToast()).toMatchObject({ type: "error", message: "disk full" }));
    expect(api.exportActivityGpx).toHaveBeenCalledWith("tri", "/out/a_private.gpx", expect.any(Number));
  });
});

describe("ActivityDetailPage refusals (#182)", () => {
  /** The backend refuses with a bare string; a JS-side failure is an
   * Error. The toast carries the words alone either way. */
  for (const [kind, make] of [
    ["an uncoded command error", (m: string) => commandError(null, m)],
    ["a string", (m: string) => m],
    ["an Error", (m: string) => new Error(m)],
  ] as const) {
    it(`toasts why an unmerge was refused with ${kind}, and stays on the page`, async () => {
      vi.mocked(api.getActivityDetail).mockResolvedValue(
        detail({ legs: [leg({ source_activity_id: "swim-1" }), leg({ leg_number: 2, sport_type: "run", source_activity_id: "run-1" })] }),
      );
      vi.mocked(api.unmergeTriathlon).mockRejectedValue(make("a leg was deleted meanwhile"));
      renderPage();
      fireEvent.click(await screen.findByLabelText("Unmerge"));
      await waitFor(() => expect(lastToast()).toMatchObject({ type: "error", message: "a leg was deleted meanwhile" }));
      expect(screen.queryByText("Library")).toBeNull();
    });

    it(`toasts why a title could not be saved with ${kind}`, async () => {
      vi.mocked(api.getActivityDetail).mockResolvedValue(detail({ is_multisport: false, activity: { ...detail().activity, sport_type: "ride" } }));
      vi.mocked(api.updateActivity).mockRejectedValue(make("title too long"));
      renderPage();
      fireEvent.click(await screen.findByText("rename"));
      await waitFor(() => expect(lastToast()).toMatchObject({ type: "error", message: "title too long" }));
      expect(api.updateActivity).toHaveBeenCalledWith("tri", { title: "Renamed" });
    });
  }
});

describe("ActivityDetailPage's way to the trainer (#487)", () => {
  const ride = (sport: string, lat: (number | null)[], over: Partial<ActivityDetail> = {}) =>
    detail({
      is_multisport: false,
      activity: { ...detail().activity, id: "r1", sport_type: sport, title: "Route" } as Activity,
      trackpoints: { ...columns(), lat, lon: lat } as TrackPointColumns,
      ...over,
    });
  const corner = () => routeMap.props[routeMap.props.length - 1].corner as { type: unknown; props: { activityId: string } } | undefined;

  it("offers a ride's route in the map's corner", async () => {
    routeMap.props.length = 0;
    vi.mocked(api.getActivityDetail).mockResolvedValue(ride("virtual_ride", [45.1, 45.2]));
    renderPage();
    await waitFor(() => expect(routeMap.props.length).toBeGreaterThan(0));
    expect(corner()!.type).toBe(RideCourse);
    expect(corner()!.props).toEqual({ activityId: "r1" });
  });

  it("offers none for a run, nor for a ride with no track", async () => {
    for (const [sport, lat] of [["run", [45.1, 45.2]], ["indoor_ride", [null, null]]] as const) {
      routeMap.props.length = 0;
      vi.mocked(api.getActivityDetail).mockResolvedValue(ride(sport, [...lat]));
      renderPage();
      await waitFor(() => expect(routeMap.props.length).toBeGreaterThan(0));
      expect(corner()).toBeUndefined();
      cleanup();
    }
  });
});
