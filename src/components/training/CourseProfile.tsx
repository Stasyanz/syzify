import type { CourseSample } from "../../lib/types";

/** The drawing's own units; the SVG stretches to its box. */
const W = 600;

/** Where a course's elevation profile puts a distance and an elevation, in
 * the drawing's units: x along the course, y up from the lowest point (a
 * flat course in the middle). */
export function profileScale(points: CourseSample[], height: number) {
  const total = points.length > 0 ? points[points.length - 1].distance_m : 0;
  const elevations = points.map((p) => p.elevation_m);
  const low = Math.min(...elevations);
  const high = Math.max(...elevations);
  const span = high - low;
  return {
    x: (d: number) => (total > 0 ? (Math.min(Math.max(d, 0), total) / total) * W : 0),
    y: (e: number) => (span > 0 ? height - 4 - ((e - low) / span) * (height - 8) : height / 2),
  };
}

/** The outline of the profile, filled down to the bottom. */
export function profileArea(points: CourseSample[], height: number): string {
  if (points.length < 2) return "";
  const { x, y } = profileScale(points, height);
  const line = points.map((p) => `${x(p.distance_m).toFixed(1)},${y(p.elevation_m).toFixed(1)}`).join(" L");
  return `M0,${height} L${line} L${W},${height} Z`;
}

/** A course's elevation profile: the part outside the ride's start and
 * finish dimmed, and the rider's place on it. Distances are the course's
 * own, from its start. */
export function CourseProfile({
  points,
  window,
  at,
  height = 80,
  label,
}: {
  points: CourseSample[];
  window?: { start: number; finish: number };
  /** The rider, on the course. */
  at?: number;
  height?: number;
  label: string;
}) {
  if (points.length < 2) return null;
  const { x } = profileScale(points, height);
  return (
    <svg
      viewBox={`0 0 ${W} ${height}`}
      preserveAspectRatio="none"
      className="w-full block"
      style={{ height }}
      role="img"
      aria-label={label}
    >
      <path d={profileArea(points, height)} className="fill-accent/25 stroke-accent" strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
      {window && (
        <g className="fill-bg/70" data-testid="outside">
          <rect x={0} y={0} width={x(window.start)} height={height} />
          <rect x={x(window.finish)} y={0} width={W - x(window.finish)} height={height} />
        </g>
      )}
      {at != null && (
        <line
          data-testid="rider"
          x1={x(at)}
          x2={x(at)}
          y1={0}
          y2={height}
          className="stroke-ink"
          strokeWidth={2}
          vectorEffect="non-scaling-stroke"
        />
      )}
    </svg>
  );
}
