// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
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

  it.each([
    ["the map", (c: HTMLElement) => fireEvent.mouseDown(c.querySelector(".leaflet-container")!)],
    // With a place on the screen, as a mouse has: Leaflet then hands the focus to the map.
    ["its zoom button", () => fireEvent.click(screen.getByRole("button", { name: "Zoom in" }), { screenX: 10, screenY: 10 })],
  ])("leaves the gear keys to the ride after a click on %s, and keeps Leaflet's keys where no one rides", (_, click) => {
    const heard = vi.fn();
    window.addEventListener("keydown", heard);
    const clickAndPress = (rider?: { lat: number; lon: number }) => {
      const { container } = render(<CourseMap points={along(20)} window={{ start: 500, finish: 1500 }} rider={rider} />);
      click(container);
      // A key goes to whatever has the focus.
      fireEvent.keyDown(document.activeElement!, { key: "ArrowUp", keyCode: 38 });
      fireEvent.keyDown(document.activeElement!, { key: "+", keyCode: 187 });
    };
    try {
      clickAndPress({ lat: 45.007, lon: 7 });
      expect(heard).toHaveBeenCalledTimes(2);
      cleanup();
      heard.mockClear();
      // Picking a route: the arrows pan the map.
      clickAndPress();
      expect(heard).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", heard);
    }
  });
});
