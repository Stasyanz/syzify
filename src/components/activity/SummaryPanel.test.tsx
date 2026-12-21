// @vitest-environment happy-dom
import { describe, it, expect, afterEach } from "vitest";
import { render, cleanup } from "@testing-library/react";
import type { Activity } from "../../lib/types";
import { SummaryPanel } from "./SummaryPanel";
import { useLanguageStore } from "../../lib/i18n";

afterEach(cleanup);

function makeActivity(sport: string): Activity {
  return {
    id: "a1",
    sport_type: sport,
    start_time: "2026-07-04T06:47:00+00:00",
    distance_m: 4000,
    duration_s: 4440,
    avg_speed_mps: 0.9,
    elev_gain_m: 15, // GPS noise for a swim, real gain for a ride
    avg_hr: null,
    calories: null,
  } as unknown as Activity;
}

describe("SummaryPanel in the interface language (#232)", () => {
  it("writes the values and units the language's way", () => {
    useLanguageStore.getState().setPref("ru");
    try {
      const a = { ...makeActivity("ride"), avg_speed_mps: 7.5, calories: 1240.4 } as Activity;
      const { container } = render(<SummaryPanel activity={a} />);
      const text = container.textContent!;
      // Each tile sets its unit apart from the number.
      expect(text).toContain("4,00км");
      expect(text).toContain("Ср. скорость27,0км/ч");
      expect(text).toContain("1240ккал");
    } finally {
      useLanguageStore.getState().setPref("system");
    }
  });

  it("names the tiles in the language (#234)", () => {
    useLanguageStore.getState().setPref("ru");
    try {
      const a = { ...makeActivity("run"), avg_hr: 150, calories: 500 } as Activity;
      const { container } = render(<SummaryPanel activity={a} />);
      const labels = Array.from(container.querySelectorAll(".uppercase"), (l) => l.textContent);
      expect(labels).toEqual(["Дистанция", "Время", "Ср. темп", "Ср. пульс", "Калории", "Набор высоты"]);
    } finally {
      useLanguageStore.getState().setPref("system");
    }
  });
});

describe("SummaryPanel elevation tile", () => {
  it("shown for land sports", () => {
    const { container } = render(<SummaryPanel activity={makeActivity("ride")} />);
    expect(container.textContent).toContain("Elev Gain");
  });

  it("hidden for water sports (swim elevation is GPS noise)", () => {
    for (const sport of ["swim", "open_water"]) {
      const { container } = render(<SummaryPanel activity={makeActivity(sport)} />);
      expect(container.textContent).not.toContain("Elev Gain");
      // The rest of the summary is intact.
      expect(container.textContent).toContain("Distance");
      expect(container.textContent).toContain("Duration");
      cleanup();
    }
  });
});

describe("SummaryPanel time without GPS (#256)", () => {
  it("says how long the GPS was gone and that the map leaves it out", () => {
    const { container } = render(<SummaryPanel activity={makeActivity("ride")} noGpsSeconds={23 * 60 + 10} />);
    expect(container.textContent).toContain("No GPS for 23 minutes — those stretches are missing from the map");
  });

  it("says nothing under a minute or without the figure", () => {
    const short = render(<SummaryPanel activity={makeActivity("ride")} noGpsSeconds={45} />);
    expect(short.container.textContent).not.toContain("No GPS");
    cleanup();
    const none = render(<SummaryPanel activity={makeActivity("ride")} />);
    expect(none.container.textContent).not.toContain("No GPS");
  });

  it("speaks the interface language", () => {
    useLanguageStore.getState().setPref("ru");
    try {
      const { container } = render(<SummaryPanel activity={makeActivity("ride")} noGpsSeconds={5 * 60} />);
      expect(container.textContent).toContain("5 минут без GPS — этого на карте нет");
    } finally {
      useLanguageStore.getState().setPref("system");
    }
  });
});

describe("SummaryPanel: the maximum beside the average (#538)", () => {
  const drawn = (a: Activity) => Array.from(render(<SummaryPanel activity={a} />).container.querySelectorAll(".uppercase"), (l) => ({ label: l.textContent, tip: l.parentElement!.getAttribute("data-tip"), value: l.nextElementSibling!.textContent }));
  const tiles = (a: Activity) => Object.fromEntries(drawn(a).map((d) => [d.label, d.value]));
  const tips = (a: Activity) => Object.fromEntries(drawn(a).map((d) => [d.label, d.tip]));
  const ride = { ...makeActivity("ride"), avg_speed_mps: 7.5, max_speed_mps: 14.5, avg_hr: 142, max_hr: 171, avg_power_w: 185.4, max_power_w: 640, calories: 900 } as Activity;

  it("shows speed, heart rate and power as average / maximum under one unit, named shortly, the full name a tip", () => {
    expect(tiles(ride)).toMatchObject({ Speed: "27.0 / 52.2km/h", "Heart rate": "142 / 171bpm", Power: "185 / 640W" });
    cleanup();
    expect(tips(ride)).toEqual({ Distance: null, Duration: null, Speed: "Avg / Max Speed", "Heart rate": "Avg / Max HR", Power: "Avg / Max Power", Calories: null, "Elev Gain": null });
  });

  it("hangs the tip on the tile, which cuts nothing off, and keeps the last tile's tip to the window's edge", () => {
    // Power is the last tile of a ride indoors: no calories recorded, no elevation gain shown.
    const { container } = render(<SummaryPanel activity={{ ...ride, sport_type: "indoor_ride", calories: null } as Activity} />);
    const all = Array.from(container.querySelectorAll(".uppercase"), (l) => l.parentElement!);
    expect(all.map((tile) => [tile.getAttribute("data-tip"), tile.classList.contains("tip-left"), tile.classList.contains("overflow-hidden")])).toEqual([
      [null, false, false],
      [null, false, false],
      ["Avg / Max Speed", false, false],
      ["Avg / Max HR", false, false],
      ["Avg / Max Power", true, false],
    ]);
    // The name itself may be cut short with dots; the rings are cut by their own box.
    expect(all[4].querySelector(".uppercase")!.classList.contains("truncate")).toBe(true);
    expect(all[4].querySelector("svg")!.parentElement!.classList.contains("overflow-hidden")).toBe(true);
  });

  it("shows a run's pace as average / best", () => {
    const run = { ...makeActivity("run"), avg_speed_mps: 3.2, max_speed_mps: 4.1 } as Activity;
    expect(tiles(run)).toMatchObject({ Pace: "5:13 / 4:04/km" });
    cleanup();
    expect(tips(run).Pace).toBe("Avg / Best Pace");
  });

  it("shows the average alone, under its old name and with no tip, where no maximum was recorded or it is below the average", () => {
    for (const none of [null, 0, 1]) {
      const a = { ...ride, max_speed_mps: none, max_hr: none, max_power_w: none } as Activity;
      expect(drawn(a).filter((d) => d.label!.startsWith("Avg"))).toEqual([
        { label: "Avg Speed", tip: null, value: "27.0km/h" },
        { label: "Avg HR", tip: null, value: "142bpm" },
        { label: "Avg Power", tip: null, value: "185W" },
      ]);
      cleanup();
    }
  });

  it("has no power tile without power, and no maximum beside a speed that is not there or is nothing", () => {
    const got = tiles({ ...ride, avg_power_w: null, avg_speed_mps: null } as Activity);
    expect(Object.keys(got)).toEqual(["Distance", "Duration", "Avg Speed", "Heart rate", "Calories", "Elev Gain"]);
    expect(got["Avg Speed"]).toBe("--");
    cleanup();
    // A treadmill's pace of nothing keeps its dashes, and no best pace beside them.
    expect(tiles({ ...makeActivity("run"), avg_speed_mps: 0, max_speed_mps: 3.1 } as Activity)["Avg Pace"]).toBe("--");
  });

  it("names the tiles in Russian, in their order: power before the calories, the elevation gain last", () => {
    useLanguageStore.getState().setPref("ru");
    try {
      expect(tips(ride)).toEqual({ Дистанция: null, Время: null, Скорость: "Ср. / макс. скорость", Пульс: "Ср. / макс. пульс", Мощность: "Ср. / макс. мощность", Калории: null, "Набор высоты": null });
      cleanup();
      expect(Object.keys(tiles(ride))).toEqual(["Дистанция", "Время", "Скорость", "Пульс", "Мощность", "Калории", "Набор высоты"]);
    } finally {
      useLanguageStore.getState().setPref("system");
    }
  });
});
