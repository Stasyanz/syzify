// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import type { CourseSample } from "../../lib/types";
import { CourseMap } from "./CourseMap";

afterEach(cleanup);

const along = (n: number): CourseSample[] =>
  Array.from({ length: n }, (_, i) => ({ distance_m: i * 100, lat: 45 + i * 0.001, lon: 7, elevation_m: 100, grade_pct: 0 }));

describe("CourseMap", () => {
  it("draws the course, the ride's part of it and the rider", () => {
    const { container } = render(<CourseMap points={along(20)} window={{ start: 500, finish: 1500 }} rider={{ lat: 45.007, lon: 7 }} />);
    expect(screen.getByTestId("course-map")).toBeTruthy();
    // The whole course, the ride's part and the rider's dot.
    expect(container.querySelectorAll("path.leaflet-interactive").length).toBe(3);
    expect(screen.getByRole("button", { name: "Zoom in" })).toBeTruthy();
  });

  it("draws no ride's part when the window holds a single point, and nothing for less than a line", () => {
    const { container } = render(<CourseMap points={along(20)} window={{ start: 500, finish: 550 }} />);
    expect(container.querySelectorAll("path.leaflet-interactive").length).toBe(1);
    cleanup();
    const { container: none } = render(<CourseMap points={along(1)} window={{ start: 0, finish: 0 }} />);
    expect(none.innerHTML).toBe("");
  });
});
