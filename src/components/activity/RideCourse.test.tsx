// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import type { TrackPointColumns, TrainingLive } from "../../lib/types";

const live = vi.hoisted(() => ({ now: null as unknown }));
const asked = vi.hoisted(() => ({ times: 0 }));
vi.mock("../../hooks/useTrainingLive", () => ({
  useTrainingLive: () => {
    asked.times += 1;
    return live.now;
  },
}));

import { useLanguageStore } from "../../lib/i18n";
import { useSimCourseStore } from "../../stores/simCourseStore";
import { RideCourse, ridesAsCourse } from "./RideCourse";

const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15";
const agent = (value: string) => vi.spyOn(navigator, "userAgent", "get").mockReturnValue(value);

function Where() {
  return <p data-testid="where">{useLocation().pathname}</p>;
}
const show = () =>
  render(
    <MemoryRouter initialEntries={["/activity/a1"]}>
      <Routes>
        <Route path="/activity/:id" element={<RideCourse activityId="a1" />} />
        <Route path="/training" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  );
const session = (phase: TrainingLive["phase"], over: Partial<TrainingLive> = {}) => ({ phase, sim: null, erg: null, workout: null, ...over }) as TrainingLive;
const NAME = "Ride this route on the trainer";

beforeEach(() => {
  act(() => useLanguageStore.getState().setPref("en"));
  useSimCourseStore.setState({ asked: null });
  live.now = null;
  asked.times = 0;
  agent(MAC);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("ridesAsCourse", () => {
  const track = (lat: (number | null)[], lon: (number | null)[] = lat) => ({ lat, lon }) as unknown as TrackPointColumns;
  it("is a ride of any kind with a track", () => {
    for (const sport of ["ride", "mountain_bike", "indoor_ride", "virtual_ride"]) expect(ridesAsCourse(sport, track([null, 45.1])), sport).toBe(true);
  });
  it("is not another sport, whatever its track", () => {
    for (const sport of ["run", "virtual_run", "hike", "triathlon", "swim", "other", ""]) expect(ridesAsCourse(sport, track([45.1, 45.2])), sport).toBe(false);
  });
  it("is not a ride with no place in its track: none at all, or half a place", () => {
    expect(ridesAsCourse("ride", track([]))).toBe(false);
    expect(ridesAsCourse("ride", track([null, null]))).toBe(false);
    expect(ridesAsCourse("indoor_ride", track([45.1], [null]))).toBe(false);
    expect(ridesAsCourse("indoor_ride", track([null], [7.2]))).toBe(false);
  });
});

describe("RideCourse", () => {
  it("goes to the trainer's screen asking for the activity's route; says it in words, with no tip to repeat them", () => {
    show();
    const button = screen.getByRole("button", { name: NAME });
    expect(button.textContent).toBe("Ride this route");
    expect(button.hasAttribute("data-tip")).toBe(false);
    expect(button.getAttribute("aria-disabled")).toBe("false");
    expect(button.hasAttribute("aria-describedby")).toBe(false);
    expect(button.className).not.toContain("cursor-not-allowed");
    fireEvent.click(button);
    expect(screen.getByTestId("where").textContent).toBe("/training");
    expect(useSimCourseStore.getState().asked).toEqual({ kind: "activity", id: "a1" });
  });

  it("is there before the session is known, and with the devices connected and no ride yet, a finished workout too", () => {
    for (const now of [undefined, session("pairing"), session("pairing", { workout: { done: true } as TrainingLive["workout"] })]) {
      live.now = now;
      useSimCourseStore.setState({ asked: null });
      show();
      fireEvent.click(screen.getByRole("button"));
      expect(useSimCourseStore.getState().asked).toEqual({ kind: "activity", id: "a1" });
      cleanup();
    }
  });

  /** It is there, is not pressed, and says `why` to the eye and to a screen reader. */
  const held = (why: string) => {
    show();
    const button = screen.getByRole("button", { name: NAME });
    expect(button.getAttribute("aria-disabled")).toBe("true");
    // Not disabled: it is found with Tab, and described by the reason.
    expect((button as HTMLButtonElement).disabled).toBe(false);
    expect(button.getAttribute("data-tip")).toBe(why);
    const said = document.getElementById(button.getAttribute("aria-describedby")!)!;
    expect(said.textContent).toBe(why);
    // For a screen reader only: the eye has the tip.
    expect(said.className).toContain("sr-only");
    expect(button.className).toContain("cursor-not-allowed");
    // By the map's right edge: the tip opens leftwards.
    expect(button.classList.contains("tip-left")).toBe(true);
    fireEvent.click(button);
    expect(screen.queryByTestId("where")).toBeNull();
    expect(useSimCourseStore.getState().asked).toBeNull();
    cleanup();
  };

  it("cannot be pressed while a ride is going on, paused or being saved: it stays, and says why", () => {
    for (const phase of ["riding", "paused", "finishing"] as const) {
      live.now = session(phase);
      held("A ride is going on. Finish it to ride this route.");
    }
  });

  it("cannot be pressed before the ride while ERG or a workout drives the trainer: the trainer's screen offers no route then", () => {
    for (const over of [{ erg: { target_w: 150, state: "ready" } }, { workout: { done: false } }, { sim: {} }] as Partial<TrainingLive>[]) {
      live.now = session("pairing", over);
      held("ERG or a workout drives the trainer now. Clear it to ride this route.");
    }
  });

  it("is not there where a trainer cannot be ridden, and does not ask about the session", () => {
    agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36");
    // Asked, it would be found held.
    live.now = session("riding");
    show();
    expect(screen.queryByRole("button")).toBeNull();
    expect(asked.times).toBe(0);
  });

  it("speaks the interface's language", () => {
    act(() => useLanguageStore.getState().setPref("ru"));
    show();
    expect(screen.getByRole("button", { name: "Проехать этот маршрут на станке" }).textContent).toBe("Проехать маршрут");
    cleanup();
    live.now = session("riding");
    act(() => useLanguageStore.getState().setPref("it"));
    show();
    expect(screen.getByRole("button", { name: "Percorri questo percorso sui rulli" }).getAttribute("data-tip")).toBe("C'è una pedalata in corso. Terminala per percorrere questo percorso.");
    cleanup();
    live.now = session("pairing", { erg: { target_w: 150, state: "ready" } } as Partial<TrainingLive>);
    act(() => useLanguageStore.getState().setPref("ru"));
    show();
    expect(screen.getByRole("button").getAttribute("data-tip")).toBe("Сейчас станком управляет ERG или тренировка. Снимите их, чтобы проехать этот маршрут.");
  });
});
