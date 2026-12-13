import { useEffect, useRef, useState } from "react";
import { Map as MapLibreMap, addProtocol, setWorkerUrl, type GeoJSONSource, type StyleSpecification } from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?url";
import { errorText } from "../../lib/errors";
import { useT } from "../../lib/i18n";
import type { CourseSample } from "../../lib/types";
import { headingAt, pointAt, riderDistance, turnShare, turnToward } from "./courseCamera";
import { isLetterKey, isRideKey } from "./gearKeys";
import { OSM_CREDIT, SATELLITE_CREDIT, TERRAIN_CREDIT } from "./mapCredits";
import { TILE_SCHEME, loadTile } from "./mapTiles";

// The worker from the app's own origin: no blob: worker, so the CSP keeps
// worker-src 'self'. MapLibre does not find it by itself on tauri://.
setWorkerUrl(workerUrl);
addProtocol(TILE_SCHEME, loadTile);

/** The chase camera: behind and above the rider, looking along the road. */
const PITCH = 65;
const ZOOM = 16.2;
/** The zoom the rider may pick, and a step of the buttons. Past the map's
 * own levels (19) MapLibre enlarges the last tiles: softer, but close to the
 * rider. */
const ZOOM_MIN = 12;
const ZOOM_MAX = 20;
const ZOOM_STEP = 0.5;
/** The rider's zoom, kept across the panel's view and full screen. */
let chosenZoom = ZOOM;
/** Zoom levels a second while ↑ or ↓ is held. */
const ZOOM_RATE = 1.4;
/** How fast the camera's zoom follows its target: the share of the gap a
 * second (about an eighth of a second to settle). */
const ZOOM_EASE = 8;
/** How far ahead the road's direction is taken, metres. */
const LOOK_AHEAD_M = 80;
/** How strongly the terrain's relief is drawn. */
const EXAGGERATION = 1.4;

function clampZoom(z: number): number {
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z));
}

function line(points: CourseSample[]) {
  return {
    type: "Feature" as const,
    properties: {},
    geometry: { type: "LineString" as const, coordinates: points.map((p) => [p.lon, p.lat]) },
  };
}

function riderFeature(lon: number, lat: number) {
  return { type: "Feature" as const, properties: {}, geometry: { type: "Point" as const, coordinates: [lon, lat] } };
}

function style(
  points: CourseSample[],
  window: { start: number; finish: number },
  rider: { lon: number; lat: number },
  satellite: boolean,
): StyleSpecification {
  const tiles = (layer: string) => [`${TILE_SCHEME}://${layer}/{z}/{x}/{y}`];
  const ride = points.filter((p) => p.distance_m >= window.start && p.distance_m <= window.finish);
  return {
    version: 8,
    sources: {
      ground: satellite
        ? { type: "raster", tiles: tiles("esri"), tileSize: 256, maxzoom: 19, attribution: SATELLITE_CREDIT }
        : { type: "raster", tiles: tiles("osm"), tileSize: 256, maxzoom: 19, attribution: OSM_CREDIT },
      dem: {
        type: "raster-dem",
        tiles: tiles("dem"),
        tileSize: 256,
        maxzoom: 15,
        encoding: "terrarium",
        attribution: TERRAIN_CREDIT,
      },
      course: { type: "geojson", data: line(points) },
      ride: { type: "geojson", data: line(ride.length >= 2 ? ride : points) },
      rider: { type: "geojson", data: riderFeature(rider.lon, rider.lat) },
    },
    layers: [
      { id: "ground", type: "raster", source: "ground" },
      // A photograph has the sun's own shadows.
      ...(satellite ? [] : [{ id: "hills", type: "hillshade" as const, source: "dem", paint: { "hillshade-exaggeration": 0.35 } }]),
      { id: "course", type: "line", source: "course", paint: { "line-color": "#8a8a8a", "line-width": 3, "line-opacity": 0.6 } },
      { id: "ride", type: "line", source: "ride", paint: { "line-color": "#e07040", "line-width": 6 } },
      {
        id: "rider",
        type: "circle",
        source: "rider",
        paint: { "circle-radius": 8, "circle-color": "#e07040", "circle-stroke-color": "#ffffff", "circle-stroke-width": 3 },
      },
    ],
    terrain: { source: "dem", exaggeration: EXAGGERATION },
  };
}

export interface Course3DProps {
  points: CourseSample[];
  window: { start: number; finish: number };
  rider: { distance_m: number; speed_kmh: number };
  /** The whole screen, edge to edge; else a card on a page. */
  fill?: boolean;
  /** Satellite imagery in place of the map, and the button that changes it
   * (#418); none without the rider's key. */
  satellite?: { on: boolean; toggle: () => void };
  /** It cannot be drawn here (no WebGL), and why. */
  onFail: (why: string) => void;
}

/** The ride's course in 3D, the camera chasing the rider (#408). The default
 * export, so `RideMap` loads it, and MapLibre with it, only when asked for. */
export default function Course3D({ points, window, rider, fill = false, satellite, onFail }: Course3DProps) {
  const t = useT();
  const box = useRef<HTMLDivElement>(null);
  const fail = useRef(onFail);
  fail.current = onFail;
  // The ride's last report, and when it came: the frames move the rider on.
  const report = useRef({ distance: rider.distance_m, speed: rider.speed_kmh, at: performance.now() });
  // The zoom: the camera's (`zoomRef`, eased every frame) chases a target
  // (`target`), which the buttons and the wheel set and a held ↑ / ↓ moves on
  // smoothly. The state is only for the buttons' limits.
  const [zoom, setZoomState] = useState(chosenZoom);
  const zoomRef = useRef(zoom);
  const target = useRef(zoom);
  /** ↑ held: +1, ↓ held: −1, none: 0. */
  const hold = useRef(0);
  const setZoom = (z: number) => {
    chosenZoom = target.current = clampZoom(z);
    setZoomState(target.current);
  };
  // ↑ / ↓ zoom (← / → shift the gears), held, smoothly, until let go. Z: all
  // the way in, or all the way out, whichever is farther.
  useEffect(() => {
    const onDown = (e: KeyboardEvent) => {
      const way = e.key === "ArrowUp" ? 1 : e.key === "ArrowDown" ? -1 : 0;
      const toggle = isLetterKey(e, "z") && !e.repeat;
      if ((way === 0 && !toggle) || !isRideKey(e)) return;
      e.preventDefault();
      // The frames zoom on while held: the key's repeats add nothing.
      if (way !== 0) hold.current = way;
      else setZoom(target.current >= (ZOOM_MIN + ZOOM_MAX) / 2 ? ZOOM_MIN : ZOOM_MAX);
    };
    const onUp = (e: KeyboardEvent) => {
      if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
      if ((e.key === "ArrowUp" ? 1 : -1) === hold.current) hold.current = 0;
      setZoomState(target.current);
    };
    // A key let go while the window had no focus never comes up: stop.
    const onBlur = () => {
      hold.current = 0;
      setZoomState(target.current);
    };
    // globalThis: the `window` prop (the ride's stretch) shadows the global.
    globalThis.addEventListener("keydown", onDown);
    globalThis.addEventListener("keyup", onUp);
    globalThis.addEventListener("blur", onBlur);
    return () => {
      globalThis.removeEventListener("keydown", onDown);
      globalThis.removeEventListener("keyup", onUp);
      globalThis.removeEventListener("blur", onBlur);
    };
  }, []);

  // The wheel zooms full screen. On the page it scrolls the page, as over the
  // flat map, unless Ctrl or Cmd is held. Not React's onWheel: that one is
  // passive and could not stop the scroll.
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!fill && !e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      setZoom(target.current - e.deltaY * 0.01);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [fill]);

  useEffect(() => {
    report.current = { distance: rider.distance_m, speed: rider.speed_kmh, at: performance.now() };
  }, [rider.distance_m, rider.speed_kmh]);

  const imagery = satellite?.on ?? false;
  useEffect(() => {
    if (!box.current || points.length < 2) return;
    let m: MapLibreMap;
    try {
      const start = pointAt(points, report.current.distance);
      m = new MapLibreMap({
        container: box.current,
        style: style(points, window, start, imagery),
        center: [start.lon, start.lat],
        zoom: zoomRef.current,
        pitch: PITCH,
        bearing: headingAt(points, report.current.distance, LOOK_AHEAD_M, 0),
        maxPitch: 85,
        interactive: false,
        attributionControl: { compact: true },
      });
    } catch (e) {
      fail.current(errorText(e));
      return;
    }
    // A tile that did not come (no network) leaves a gap, not an error to show.
    m.on("error", (e) => console.warn("[3d]", errorText(e.error)));

    let frame = 0;
    let heading = m.getBearing();
    let last = performance.now();
    const tick = (now: number) => {
      const dt = Math.min(Math.max(now - last, 0) / 1000, 0.1);
      last = now;
      if (hold.current !== 0) chosenZoom = target.current = clampZoom(target.current + hold.current * ZOOM_RATE * dt);
      zoomRef.current += (target.current - zoomRef.current) * Math.min(1, dt * ZOOM_EASE);
      const d = riderDistance(report.current.distance, report.current.speed, report.current.at, now, window.finish);
      const here = pointAt(points, d);
      heading = turnToward(heading, headingAt(points, d, LOOK_AHEAD_M, heading), turnShare(dt));
      // Not behind isStyleLoaded(): it is false while any tile loads, and
      // the rider would stand still under a moving camera.
      m.getSource<GeoJSONSource>("rider")?.setData(riderFeature(here.lon, here.lat));
      m.jumpTo({ center: [here.lon, here.lat], bearing: heading, pitch: PITCH, zoom: zoomRef.current });
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(frame);
      m.remove();
    };
    // A new course, window or ground rebuilds the map; the rider moves within it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [points, window.start, window.finish, imagery]);

  // The flat map's own buttons (Leaflet's, as App.css colors them), in the
  // same corner: switching 2D and 3D moves nothing.
  const button = "block w-[30px] h-[30px] bg-card text-ink text-[22px] leading-none font-bold hover:bg-card-2 disabled:text-faint disabled:hover:bg-card";
  return (
    <div className={`relative overflow-hidden isolate ${fill ? "" : "rounded-lg border border-border"}`} style={{ height: fill ? "100%" : 360 }} data-testid="course-3d">
      <div
        ref={box}
        // Inline: maplibre-gl.css sets .maplibregl-map { position: relative },
        // which would beat a class and leave the map 0 px high.
        style={{ position: "absolute", inset: 0 }}
      />
      <div
        className="absolute top-2.5 left-2.5 overflow-hidden rounded border-2 border-black/20 bg-clip-padding"
        style={{ fontFamily: "'Lucida Console', Monaco, monospace" }}
        data-testid="zoom"
      >
        <button type="button" aria-label={t("common.map.zoomIn")} className={`${button} border-b border-border`} disabled={zoom >= ZOOM_MAX} onClick={() => setZoom(target.current + ZOOM_STEP)}>
          +
        </button>
        <button type="button" aria-label={t("common.map.zoomOut")} className={button} disabled={zoom <= ZOOM_MIN} onClick={() => setZoom(target.current - ZOOM_STEP)}>
          −
        </button>
      </div>
      {satellite && (
        <button
          type="button"
          className="absolute top-[84px] left-2.5 px-2 py-1 rounded border-2 border-black/20 bg-clip-padding bg-card text-ink text-xs font-medium hover:bg-card-2"
          onClick={satellite.toggle}
          aria-keyshortcuts="S"
        >
          {satellite.on ? t("training.view.map") : t("training.view.satellite")}
          <span className="ml-1.5 text-muted" aria-hidden="true" translate="no">
            S
          </span>
        </button>
      )}
    </div>
  );
}
