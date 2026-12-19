import { useEffect, useMemo, useState } from "react";
import ReactDOM from "react-dom/client";
import "../src/App.css";
import World3D, { type FlightReport } from "../src/components/training/world/World3D";
import { HeightField, fetchTerrarium, loadTiles, tilesAround, type TileFetch } from "../src/components/training/world/dem";
import { frameAt, toLat, toLon, toX, toZ } from "../src/components/training/world/geo";
import type { PlacesFetch } from "../src/components/training/world/places";
import { blur } from "../src/components/training/world/road";
import type { Daytime } from "../src/components/training/world/sun";
import type { SeasonPick } from "../src/components/training/world/seasons";
import type { Weather } from "../src/components/training/world/weather";
import { errorText } from "../src/lib/errors";
import { protocolBase } from "../src/lib/protocolUrl";
import type { CourseSample } from "../src/lib/types";

// The spike's own page (#434): the world for a made-up course or a GPX file,
// in a browser, without the app around it. Not part of the build.

const tiles = new Map<string, Promise<Float32Array | null>>();
/** In the app's window, the app's tile cache; in a browser, the open data
 * set itself. Kept, so a rebuilt world asks for nothing twice. */
const fetchTile: TileFetch = (zoom, x, y) => {
  const key = `${zoom}/${x}/${y}`;
  let tile = tiles.get(key);
  if (!tile) {
    const url = "__TAURI_INTERNALS__" in globalThis ? `${protocolBase("tile")}dem/${key}.png` : `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${key}.png`;
    tile = fetchTerrarium(url).catch(() => null);
    tiles.set(key, tile);
  }
  return tile;
};

let placesAddress: Promise<string> | null = null;
/** What stands where (#436), with `?places=1` only: in the app's window
 * through the app, which asks the user's leave; in a browser from
 * OpenFreeMap itself, for the stand's own made-up and public courses. */
const fetchPlaces: PlacesFetch = async (zoom, x, y) => {
  let url = `${protocolBase("tile")}places/${zoom}/${x}/${y}`;
  if (!("__TAURI_INTERNALS__" in globalThis)) {
    placesAddress ??= fetch("https://tiles.openfreemap.org/planet").then(async (r) => ((await r.json()) as { tiles: string[] }).tiles[0]);
    url = (await placesAddress).replace("{z}", String(zoom)).replace("{x}", String(x)).replace("{y}", String(y));
  }
  const response = await fetch(url);
  return response.ok ? new Uint8Array(await response.arrayBuffer()) : null;
};

/** A made-up road: it wanders by two slow waves, with a stack of hairpins
 * in the middle. No real road: it crosses the slopes as it pleases, which
 * is hard on the cut and fill. */
function wander(lat0: number, lon0: number, km: number, heading0: number): { lat: number; lon: number }[] {
  const f = frameAt(lat0, lon0);
  const out: { lat: number; lon: number }[] = [];
  let x = 0;
  let z = 0;
  const step = 10;
  let turn = 0;
  for (let s = 0; s <= km * 1000; s += step) {
    out.push({ lat: toLat(f, z), lon: toLon(f, x) });
    // Hairpins between 40 % and 50 % of the way: half a turn every 180 m.
    const part = s / (km * 1000);
    if (part > 0.4 && part < 0.5) {
      const leg = Math.floor((s - 0.4 * km * 1000) / 180);
      const want = (leg % 2 === 0 ? 1 : -1) * 1.35;
      turn += (want - turn) * 0.35;
    } else {
      turn += (0 - turn) * 0.2;
    }
    const heading = heading0 + 0.9 * Math.sin(s / 700) + 0.6 * Math.sin(s / 1900 + 1) + turn;
    x += Math.sin(heading) * step;
    z -= Math.cos(heading) * step;
  }
  return out;
}

/** A made-up mountain road: from a valley's floor it keeps to the grade
 * `grade(s)` asks for at `s` metres, each 10 m taking the direction nearest
 * it, as a built road keeps to a slope it can hold. `zoom` is the terrain it
 * feels its way by: coarse for a long road, which crosses many tiles. */
async function climb(lat0: number, lon0: number, km: number, heading0: number, grade: (s: number) => number, zoom = 13): Promise<{ lat: number; lon: number }[]> {
  const f = frameAt(lat0, lon0);
  const field = new HeightField(zoom, f);
  await loadTiles(field, tilesAround(f, zoom, [0], [0], km * 600), fetchTile);
  const out: { lat: number; lon: number }[] = [];
  // From the valley's floor: the lowest place within 3 km.
  let x = 0;
  let z = 0;
  for (let gx = -3000; gx <= 3000; gx += 100) {
    for (let gz = -3000; gz <= 3000; gz += 100) if (field.at(gx, gz) < field.at(x, z)) [x, z] = [gx, gz];
  }
  let heading = heading0;
  const step = 10;
  const look = 40;
  for (let s = 0; s <= km * 1000; s += step) {
    out.push({ lat: toLat(f, z), lon: toLon(f, x) });
    const here = field.at(x, z);
    let best = heading;
    let cost = Infinity;
    for (let k = -8; k <= 8; k++) {
      const h = heading + k * 0.02;
      const rise = (field.at(x + Math.sin(h) * look, z - Math.cos(h) * look) - here) / look;
      const c = Math.abs(rise - grade(s)) + Math.abs(k) * 0.0015;
      if (c < cost) {
        cost = c;
        best = h;
      }
    }
    // The top: no way goes up any more.
    if (zoom === 13 && cost > 0.04 && s > 1000) break;
    heading = best;
    x += Math.sin(heading) * step;
    z -= Math.cos(heading) * step;
  }
  return out;
}

/** A straight line between two places, a point every 20 m or so. */
function straight(lat0: number, lon0: number, lat1: number, lon1: number): { lat: number; lon: number }[] {
  const n = Math.ceil(Math.hypot((lat1 - lat0) * 111_000, (lon1 - lon0) * 111_000 * Math.cos((lat0 * Math.PI) / 180)) / 20);
  return Array.from({ length: n + 1 }, (_, i) => ({ lat: lat0 + ((lat1 - lat0) * i) / n, lon: lon0 + ((lon1 - lon0) * i) / n }));
}

/** A road east with a rider's stop 800 m along it (#471): aside 40 m, a turn about there, back by nearly
 * the same way and on. A recorded ride has such knots; the road is laid straight across them. */
function stopped(lat0: number, lon0: number): { lat: number; lon: number }[] {
  const at = (x: number, z: number) => ({ lat: lat0 - z / 111_000, lon: lon0 + x / (111_000 * Math.cos((lat0 * Math.PI) / 180)) });
  const out: { lat: number; lon: number }[] = [];
  for (let x = 0; x <= 800; x += 10) out.push(at(x, 0));
  for (const [x, z] of [[802, 12], [804, 26], [804, 38]]) out.push(at(x, z));
  for (let i = 1; i < 24; i++) out.push(at(804 + 8 * Math.sin((i * Math.PI) / 12), 46 - 8 * Math.cos((i * Math.PI) / 12)));
  for (const [x, z] of [[804, 38], [807, 26], [806, 12], [803, 2], [806, 0]]) out.push(at(x, z));
  for (let x = 816; x <= 2500; x += 10) out.push(at(x, 0));
  return out;
}

/** A bending road ridden 1.5 km out and back (#476), the way back recorded 9 m to the side: one road is
 * drawn for both, and the rider comes back on the other lane. */
function outAndBack(lat0: number, lon0: number): { lat: number; lon: number }[] {
  const at = (x: number, z: number) => ({ lat: lat0 - z / 111_000, lon: lon0 + x / (111_000 * Math.cos((lat0 * Math.PI) / 180)) });
  const bend = (x: number) => 60 * Math.sin(x / 250);
  const out: { lat: number; lon: number }[] = [];
  for (let x = 0; x <= 1500; x += 10) out.push(at(x, bend(x)));
  for (const [x, z] of [[1504, 2], [1505, 5], [1503, 8]]) out.push(at(x, bend(1500) + z));
  for (let x = 1500; x >= 0; x -= 10) out.push(at(x, bend(x) + 9));
  return out;
}

const PRESETS: Record<string, { name: string; line: () => { lat: number; lon: number }[] | Promise<{ lat: number; lon: number }[]> }> = {
  climb: { name: "Mountain road (made up, 14 km at 6 %)", line: () => climb(46.2, 10.9, 14, 0.5, () => 0.06) },
  hills: { name: "Rolling hills (made up, 12 km)", line: () => wander(43.47, 11.28, 12, 0.6) },
  alps: { name: "High mountains (made up, 12 km)", line: () => wander(46.54, 11.83, 12, 2.2) },
  coast: { name: "Hills over a flat coast (made up, 12 km)", line: () => wander(43.98, 10.27, 12, 2.6) },
  north: { name: "Northern hills (made up, 12 km)", line: () => wander(59.95, 10.9, 12, 0.8) },
  shore: { name: "Along a sea shore (made up, straight, 9 km)", line: () => straight(36.541, 32.01, 36.495, 32.09) },
  quay: { name: "On the land by a sea shore (made up, straight, 9 km)", line: () => straight(36.5455, 32.0156, 36.4995, 32.0956) },
  stop: { name: "A road with a rider's stop in it (made up, 2.5 km)", line: () => stopped(43.47, 11.28) },
  back: { name: "A road ridden out and back (made up, 3 km)", line: () => outAndBack(43.47, 11.28) },
  long: { name: "Long mountain road (made up, 60 km)", line: () => climb(46.2, 10.9, 60, 0.5, (s) => 0.055 * Math.sin(s / 2600), 11) },
};

/** Heights taken from the terrain are smoothed on points this far apart, metres. */
const EVEN = 10;

/** A course from a bare line: distances along it, and heights from the
 * terrain itself, smoothed as a built road's would be. */
async function courseOf(line: { lat: number; lon: number; ele?: number }[]): Promise<CourseSample[]> {
  const f = frameAt(line[0].lat, line[0].lon);
  const xs = line.map((p) => toX(f, p.lon));
  const zs = line.map((p) => toZ(f, p.lat));
  const along = [0];
  for (let i = 1; i < line.length; i++) along.push(along[i - 1] + Math.hypot(xs[i] - xs[i - 1], zs[i] - zs[i - 1]));
  let heights: Float32Array;
  if (line.every((p) => p.ele !== undefined)) {
    heights = Float32Array.from(line, (p) => p.ele!);
  } else {
    const field = new HeightField(13, f);
    await loadTiles(field, tilesAround(f, 13, xs, zs, 50), fetchTile);
    // Smoothed by metres of road, not by points: a map's line has a point
    // every few metres in a hairpin, and the terrain under a hairpin on a
    // slope jumps by tens of metres.
    const raw = xs.map((x, i) => field.at(x, zs[i]) || 0);
    const even = new Float32Array(Math.floor(along[along.length - 1] / EVEN) + 2);
    for (let k = 0, i = 0; k < even.length; k++) {
      while (i < along.length - 2 && along[i + 1] < k * EVEN) i++;
      const t = Math.min(1, Math.max(0, (k * EVEN - along[i]) / (along[i + 1] - along[i] || 1)));
      even[k] = raw[i] + (raw[i + 1] - raw[i]) * t;
    }
    blur(even, 12);
    heights = Float32Array.from(along, (d) => {
      const k = Math.min(even.length - 2, Math.floor(d / EVEN));
      return even[k] + (even[k + 1] - even[k]) * (d / EVEN - k);
    });
  }
  return line.map((p, i) => ({ distance_m: along[i], lat: p.lat, lon: p.lon, elevation_m: heights[i], grade_pct: 0 }));
}

function gpxLine(text: string): { lat: number; lon: number; ele?: number }[] {
  const doc = new DOMParser().parseFromString(text, "application/xml");
  return [...doc.querySelectorAll("trkpt, rtept")].map((p) => {
    const ele = p.querySelector("ele")?.textContent;
    return { lat: Number(p.getAttribute("lat")), lon: Number(p.getAttribute("lon")), ele: ele ? Number(ele) : undefined };
  });
}

function Spike() {
  const params = new URLSearchParams(location.search);
  const [preset, setPreset] = useState(params.get("course") ?? "hills");
  const [file, setFile] = useState<{ name: string; text: string } | null>(null);
  const [points, setPoints] = useState<CourseSample[] | null>(null);
  const [fly, setFly] = useState(Number(params.get("fly") ?? 0));
  const [at, setAt] = useState(Number(params.get("at") ?? 0));
  const [report, setReport] = useState<FlightReport | null>(null);
  const [failed, setFailed] = useState<string | null>(null);

  useEffect(() => {
    let gone = false;
    setPoints(null);
    setReport(null);
    // ?gpx=<url>: a route file from a local server, for the spike's own tests.
    const url = params.get("gpx");
    const line = file ? Promise.resolve(gpxLine(file.text)) : url ? fetch(url).then(async (r) => gpxLine(await r.text())) : Promise.resolve((PRESETS[preset] ?? PRESETS.hills).line());
    line
      .then(courseOf)
      .then((course) => {
        if (!gone) setPoints(course);
      })
      .catch((e: unknown) => setFailed(errorText(e)));
    return () => {
      gone = true;
    };
  }, [preset, file]);

  const window = useMemo(() => ({ start: 0, finish: points ? points[points.length - 1].distance_m : 0 }), [points]);
  const rider = useMemo(() => ({ distance_m: at * 1000, speed_kmh: 0 }), [at]);
  const field = { background: "#222", color: "#eee", border: "1px solid #555", borderRadius: 4, padding: "2px 6px" };
  return (
    <div style={{ height: "100%", display: "flex", flexDirection: "column", background: "#111", color: "#eee", font: "13px system-ui" }}>
      <div style={{ display: "flex", gap: 12, alignItems: "center", padding: "6px 10px", flexWrap: "wrap" }}>
        <select
          style={field}
          value={file ? "" : preset}
          onChange={(e) => {
            setFile(null);
            setPreset(e.target.value);
          }}
        >
          {file && <option value="">{file.name}</option>}
          {Object.entries(PRESETS).map(([id, p]) => (
            <option key={id} value={id}>
              {p.name}
            </option>
          ))}
        </select>
        <label>
          GPX{" "}
          <input
            type="file"
            accept=".gpx"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void f.text().then((text) => setFile({ name: f.name, text }));
            }}
          />
        </label>
        <label>
          at km <input style={{ ...field, width: 60 }} type="number" min={0} step={0.1} value={at} onChange={(e) => setAt(Number(e.target.value))} />
        </label>
        <label>
          fly m/s <input style={{ ...field, width: 60 }} type="number" min={0} step={10} value={fly} onChange={(e) => setFly(Number(e.target.value))} />
        </label>
        {report && (
          <span data-testid="report">
            flight: {report.fps.toFixed(1)} fps · 1% low {report.low1.toFixed(1)} · worst {report.worstMs.toFixed(0)} ms · script {report.scriptMs.toFixed(2)} ms · {report.calls} calls ·{" "}
            {(report.triangles / 1000).toFixed(0)}k tris max
          </span>
        )}
        {failed && <span style={{ color: "#f88" }}>{failed}</span>}
      </div>
      <div style={{ flex: 1, minHeight: 0 }}>
        {points && <World3D points={points} window={window} rider={rider} fill onFail={setFailed} fetchTile={fetchTile} fetchPlaces={params.get("places") ? fetchPlaces : null} fly={fly > 0 ? fly : undefined} onFlown={setReport} daytime={(params.get("time") as Daytime | null) ?? undefined} season={(params.get("season") as SeasonPick | null) ?? undefined} weather={(params.get("weather") as Weather | null) ?? undefined} look={params.get("style") ?? undefined} clock={params.get("date") ? () => new Date(params.get("date")!) : undefined} />}
      </div>
    </div>
  );
}

ReactDOM.createRoot(document.getElementById("root")!).render(<Spike />);
