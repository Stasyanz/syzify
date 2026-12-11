// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import type { CourseSample } from "../../lib/types";
import { CourseProfile, profileArea, profileScale } from "./CourseProfile";

afterEach(cleanup);

const point = (distance_m: number, elevation_m: number): CourseSample => ({ distance_m, lat: 45, lon: 7, elevation_m, grade_pct: 0 });

describe("CourseProfile", () => {
  it("scales the course across and its climb up, a flat one in the middle", () => {
    const climb = [point(0, 100), point(500, 150), point(1000, 200)];
    const { x, y } = profileScale(climb, 80);
    expect([x(0), x(500), x(1000)]).toEqual([0, 300, 600]);
    expect([x(-50), x(2000)]).toEqual([0, 600]);
    expect([y(100), y(200)]).toEqual([76, 4]);
    const flat = profileScale([point(0, 0), point(100, 0)], 80);
    expect(flat.y(0)).toBe(40);
    expect(profileScale([], 80).x(10)).toBe(0);
  });

  it("fills the outline down to the bottom", () => {
    expect(profileArea([point(0, 100), point(1000, 200)], 80)).toBe("M0,80 L0.0,76.0 L600.0,4.0 L600,80 Z");
    expect(profileArea([point(0, 100)], 80)).toBe("");
  });

  it("dims what lies outside the ride and marks the rider", () => {
    const points = [point(0, 100), point(1000, 200), point(2000, 150)];
    const { container } = render(<CourseProfile points={points} window={{ start: 500, finish: 1500 }} at={800} label="Profile" />);
    expect(screen.getByRole("img", { name: "Profile" })).toBeTruthy();
    const [before, after] = Array.from(container.querySelectorAll("[data-testid=outside] rect"));
    expect([before.getAttribute("width"), after.getAttribute("x"), after.getAttribute("width")]).toEqual(["150", "450", "150"]);
    expect(screen.getByTestId("rider").getAttribute("x1")).toBe("240");
    cleanup();
    render(<CourseProfile points={points} label="Profile" />);
    expect(screen.queryByTestId("outside")).toBeNull();
    expect(screen.queryByTestId("rider")).toBeNull();
    cleanup();
    const { container: none } = render(<CourseProfile points={[point(0, 0)]} label="Profile" />);
    expect(none.innerHTML).toBe("");
  });
});
