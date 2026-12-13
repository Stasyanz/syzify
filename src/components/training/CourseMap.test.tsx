// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import L from "leaflet";
import type { CourseSample } from "../../lib/types";
import { CourseMap } from "./CourseMap";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** The map as drawn, in a box of a real size (happy-dom lays nothing out). */
function drawn(rider?: { lat: number; lon: number }) {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(260);
  const made = vi.spyOn(L, "map");
  const tree = (r?: { lat: number; lon: number }) => <CourseMap points={along(100)} window={{ start: 0, finish: 9_900 }} rider={r} />;
  const { rerender } = render(tree(rider));
  const map = made.mock.results[0].value as L.Map;
  // Steps at once: no animation to wait for.
  map.options.zoomAnimation = false;
  (map as unknown as { _zoomAnimated: boolean })._zoomAnimated = false;
  return { map, move: (r: { lat: number; lon: number }) => rerender(tree(r)) };
}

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

  it("is a card on a page and fills the full screen without an edge", () => {
    const box = () => screen.getByTestId("course-map");
    render(<CourseMap points={along(20)} window={{ start: 0, finish: 1900 }} />);
    expect([box().style.height, box().className.includes("border")]).toEqual(["260px", true]);
    cleanup();
    render(<CourseMap points={along(20)} window={{ start: 0, finish: 1900 }} fill />);
    expect([box().style.height, box().className.includes("border")]).toEqual(["100%", false]);
  });

  it("draws no ride's part when the window holds a single point, and nothing for less than a line", () => {
    const { container } = render(<CourseMap points={along(20)} window={{ start: 500, finish: 550 }} />);
    expect(container.querySelectorAll("path.leaflet-interactive").length).toBe(1);
    cleanup();
    const { container: none } = render(<CourseMap points={along(1)} window={{ start: 0, finish: 0 }} />);
    expect(none.innerHTML).toBe("");
  });

  it("zooms around the rider on ↑ / ↓, and all the way in or out on Z (#408)", () => {
    const { map, move } = drawn({ lat: 45.01, lon: 7 });
    const whole = map.getZoom();
    expect(whole).toBeLessThan(15);
    expect(fireEvent.keyDown(window, { key: "ArrowUp" })).toBe(false); // the page does not scroll
    expect(map.getZoom()).toBe(whole + 1);
    expect(map.getCenter().lat).toBeCloseTo(45.01, 3);
    // The rider rode on: the next step is around where they are now.
    move({ lat: 45.03, lon: 7 });
    fireEvent.keyDown(window, { key: "ArrowUp" });
    expect(map.getCenter().lat).toBeCloseTo(45.03, 3);
    fireEvent.keyDown(window, { key: "ArrowDown" });
    expect(map.getZoom()).toBe(whole + 1);
    // Z by the physical key, then back to the whole ride.
    fireEvent.keyDown(window, { key: "я", code: "KeyZ" });
    expect(map.getZoom()).toBe(map.getMaxZoom());
    fireEvent.keyDown(window, { key: "z", code: "KeyZ" });
    expect(map.getZoom()).toBe(whole);
    // Cmd+Z is undo, and a held Z does not go back and forth.
    fireEvent.keyDown(window, { key: "z", code: "KeyZ", metaKey: true });
    fireEvent.keyDown(window, { key: "z", code: "KeyZ", repeat: true });
    expect(map.getZoom()).toBe(whole);
  });

  it("follows the rider once zoomed in, not while the whole ride is shown or after a drag (#408)", () => {
    const { map, move } = drawn({ lat: 45.01, lon: 7 });
    const pan = vi.spyOn(map, "panTo");
    const at = (lat: number) => move({ lat, lon: 7 });
    at(45.011);
    expect(pan).not.toHaveBeenCalled();
    // Closer, by the buttons or the keys: the map goes along.
    map.setZoom(map.getZoom() + 2);
    at(45.012);
    expect(pan.mock.calls.map((c) => c[0])).toEqual([[45.012, 7]]);
    // Dragged away to look ahead: it stays there…
    pan.mockClear();
    map.fire("dragstart");
    at(45.013);
    expect(pan).not.toHaveBeenCalled();
    // …until a zoom key, which comes back to the rider.
    fireEvent.keyDown(window, { key: "ArrowUp" });
    expect(map.getCenter().lat).toBeCloseTo(45.013, 3);
    at(45.014);
    expect(pan).toHaveBeenCalledTimes(1);
    // Not while a zoom is under way.
    pan.mockClear();
    map.fire("zoomstart");
    at(45.015);
    expect(pan).not.toHaveBeenCalled();
    map.fire("zoomend");
    at(45.016);
    expect(pan).toHaveBeenCalledTimes(1);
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
