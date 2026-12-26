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
function drawn(rider?: { lat: number; lon: number }, simulated = false) {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(260);
  const made = vi.spyOn(L, "map");
  const tree = (r?: { lat: number; lon: number }) => <CourseMap simulated={simulated} points={along(100)} window={{ start: 0, finish: 9_900 }} rider={r} />;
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
    const { container } = render(<CourseMap simulated={false} points={along(20)} window={{ start: 500, finish: 1500 }} rider={{ lat: 45.007, lon: 7 }} />);
    expect(screen.getByTestId("course-map")).toBeTruthy();
    // The whole course, the ride's part and the rider's dot.
    expect(container.querySelectorAll("path.leaflet-interactive").length).toBe(3);
    expect(screen.getByRole("button", { name: "Zoom in" })).toBeTruthy();
  });

  it("is a card on a page and fills the full screen without an edge", () => {
    const box = () => screen.getByTestId("course-map");
    render(<CourseMap simulated={false} points={along(20)} window={{ start: 0, finish: 1900 }} />);
    expect([box().style.height, box().className.includes("border")]).toEqual(["260px", true]);
    cleanup();
    render(<CourseMap simulated={false} points={along(20)} window={{ start: 0, finish: 1900 }} fill />);
    expect([box().style.height, box().className.includes("border")]).toEqual(["100%", false]);
  });

  it("draws no ride's part when the window holds a single point, and nothing for less than a line", () => {
    const { container } = render(<CourseMap simulated={false} points={along(20)} window={{ start: 500, finish: 550 }} />);
    expect(container.querySelectorAll("path.leaflet-interactive").length).toBe(1);
    cleanup();
    const { container: none } = render(<CourseMap simulated={false} points={along(1)} window={{ start: 0, finish: 0 }} />);
    expect(none.innerHTML).toBe("");
  });

  it("draws a virtual world's course on a blank canvas it cannot leave (#417)", () => {
    const { map } = drawn({ lat: 45.01, lon: 7 }, true);
    const box = screen.getByTestId("course-map");
    expect(box.querySelectorAll("path.leaflet-interactive").length).toBe(3);
    // No tiles, so no network and no credit; and it says why.
    expect(box.querySelector(".leaflet-tile-pane")?.children.length).toBe(0);
    expect(box.querySelector(".leaflet-control-attribution")).toBeNull();
    // Inside the map's own stacking context: under a page's sticky header.
    expect(screen.getByText("Simulated course — not a place on the map").closest(".isolate")).toBe(box);
    // The whole ride is in view, and Z has an end to zoom to.
    const whole = map.getZoom();
    expect(map.getCenter().lat).toBeCloseTo(45.0495, 3);
    const fitted = vi.spyOn(map, "fitBounds");
    fireEvent.keyDown(window, { key: "z", code: "KeyZ" });
    expect(map.getZoom()).toBe(18);
    fireEvent.keyDown(window, { key: "z", code: "KeyZ" });
    expect(map.getZoom()).toBe(whole);
    // At once: the hold around the course would cut an animated move short.
    expect(fitted.mock.calls.map((c) => c[1]?.animate)).toEqual([false]);
    map.setView([10, 10], whole, { animate: false });
    expect(map.getCenter().lat).toBeGreaterThan(44);
    cleanup();
    vi.restoreAllMocks();
    drawn({ lat: 45.01, lon: 7 });
    expect(screen.getByTestId("course-map").querySelector(".leaflet-tile-pane")?.children.length).toBe(1);
    expect(screen.getByTestId("course-map").textContent).not.toContain("Simulated");
  });

  it("makes the map anew when the course turns virtual or real under it (#417)", () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(600);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(260);
    const made = vi.spyOn(L, "map");
    const tree = (simulated: boolean) => <CourseMap simulated={simulated} points={along(100)} window={{ start: 0, finish: 9_900 }} rider={{ lat: 45.01, lon: 7 }} />;
    const { rerender } = render(tree(false));
    const credit = () => screen.getByTestId("course-map").querySelector(".leaflet-control-attribution");
    expect(credit()).not.toBeNull();
    rerender(tree(true));
    expect(credit()).toBeNull();
    const map = made.mock.results[1].value as L.Map;
    expect(map.getMaxZoom()).toBe(18);
    fireEvent.keyDown(window, { key: "z", code: "KeyZ" });
    expect(Number.isFinite(map.getCenter().lat)).toBe(true);
    rerender(tree(false));
    expect(credit()).not.toBeNull();
  });

  it("zooms all the way in around the rider, or out to the whole ride, on Z; the arrows are the gears' (#408, #551)", () => {
    const { map, move } = drawn({ lat: 45.01, lon: 7 });
    const whole = map.getZoom();
    expect(whole).toBeLessThan(15);
    // The arrows are not the map's: they shift the gears.
    for (const key of ["ArrowUp", "ArrowDown"]) expect(fireEvent.keyDown(window, { key }), key).toBe(true);
    expect(map.getZoom()).toBe(whole);
    // Z by the physical key: in, around where the rider is now; then back to the whole ride.
    move({ lat: 45.03, lon: 7 });
    expect(fireEvent.keyDown(window, { key: "я", code: "KeyZ" })).toBe(false);
    expect(map.getZoom()).toBe(map.getMaxZoom());
    expect(map.getCenter().lat).toBeCloseTo(45.03, 3);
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
    // …until the zoom key, which comes back to the rider.
    fireEvent.keyDown(window, { key: "z", code: "KeyZ" });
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
      const { container } = render(<CourseMap simulated={false} points={along(20)} window={{ start: 500, finish: 1500 }} rider={rider} />);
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

  it("follows the rider over the whole course where the ride's part is no line", () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(600);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(260);
    const made = vi.spyOn(L, "map");
    const { container } = render(<CourseMap simulated={false} points={along(20)} window={{ start: 500, finish: 550 }} rider={{ lat: 45.007, lon: 7 }} />);
    // The course and the rider's dot: no ride's part.
    expect(container.querySelectorAll("path.leaflet-interactive").length).toBe(2);
    const map = made.mock.results[0].value as L.Map;
    const whole = map.getZoom();
    // Z in, and back out to the whole course.
    fireEvent.keyDown(window, { key: "z", code: "KeyZ" });
    expect(map.getZoom()).toBe(map.getMaxZoom());
    fireEvent.keyDown(window, { key: "z", code: "KeyZ" });
    expect(map.getZoom()).toBe(whole);
  });

  it("stands its zoom buttons in the lower left corner: the ride's numbers are along the top, full screen (#551)", () => {
    render(<CourseMap simulated={false} points={along(20)} window={{ start: 0, finish: 1900 }} />);
    expect(screen.getByRole("button", { name: "Zoom in" }).closest(".leaflet-bottom.leaflet-left")).toBeTruthy();
  });

  it("as the small map shows the rider in its middle with the road about them, moves with the rider, and is not to be handled (#551)", () => {
    // A square as the full screen has it: 14 rem.
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(224);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(224);
    const made = vi.spyOn(L, "map");
    const tree = (lat: number) => <CourseMap simulated={false} points={along(100)} window={{ start: 0, finish: 9_900 }} rider={{ lat, lon: 7 }} fill mini />;
    const { rerender } = render(tree(45.03));
    const map = made.mock.results[0].value as L.Map;
    // Not the whole ride, which is 11 km long: the rider in the middle.
    expect(map.getCenter().lat).toBeCloseTo(45.03, 6);
    expect(map.getCenter().lng).toBeCloseTo(7, 6);
    // No more than a kilometre from side to side, at the widest whole zoom that keeps to it: tiles drawn at
    // another zoom are blurred.
    const across = map.distance(map.getBounds().getSouthWest(), map.getBounds().getSouthEast());
    expect(across).toBeLessThanOrEqual(1_000);
    expect(across).toBeGreaterThan(500);
    expect(Number.isInteger(map.getZoom())).toBe(true);
    // To glance at: no buttons, and neither a drag, the wheel, a double click nor two fingers move it.
    expect(screen.queryByRole("button", { name: "Zoom in" })).toBeNull();
    for (const handler of [map.dragging, map.scrollWheelZoom, map.doubleClickZoom, map.touchZoom, map.boxZoom]) expect(handler.enabled()).toBe(false);
    // The rider rides on: the map glides after them, at the zoom it has.
    const pan = vi.spyOn(map, "panTo");
    const zoom = map.getZoom();
    rerender(tree(45.031));
    expect(pan.mock.calls).toEqual([[L.latLng(45.031, 7), { duration: 1, easeLinearity: 1 }]]);
    expect(map.getZoom()).toBe(zoom);
    // Z is the big map's key, not this one's.
    fireEvent.keyDown(window, { key: "z", code: "KeyZ" });
    expect(map.getZoom()).toBe(zoom);
  });

  it("is another map when it turns from the big one to the small one: a map's options are read once", () => {
    const made = vi.spyOn(L, "map");
    const tree = (mini: boolean) => <CourseMap simulated={false} points={along(100)} window={{ start: 0, finish: 9_900 }} rider={{ lat: 45.03, lon: 7 }} mini={mini} />;
    const { rerender } = render(tree(false));
    rerender(tree(true));
    expect(made).toHaveBeenCalledTimes(2);
  });
});
