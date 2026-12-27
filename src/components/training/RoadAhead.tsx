import { useMemo } from "react";
import { formatGrade } from "../../lib/format";
import { useT } from "../../lib/i18n";
import type { SimLive } from "../../lib/types";
import { GRADE_FLAT_COLOR } from "../activity/chartZones";
import { AHEAD_M, BEHIND_M, bandPath, gradeBands, stretchAt } from "./gradeBands";
import { useSimTrack } from "./useSimTrack";

/** The strip in percent of its height: the ground under the lowest point,
 * and the room over the highest one for the rider's mark. */
const GROUND = 18;
const HEADROOM = 40;
/** Where the rider is across it, percent. */
const RIDER_X = (BEHIND_M / (BEHIND_M + AHEAD_M)) * 100;
/** The ride reports once a second: glide to each report, not jump. */
const GLIDE = "1s linear";

/** The theme's color of a grade category, the activity chart's own. */
function categoryColor(category: number): string {
  return category === 0 ? GRADE_FLAT_COLOR : `var(--grade-${category})`;
}

/** The road just ahead of the rider, as wide as its place, colored by grade,
 * with the rider's mark on it: an arrow down at the rider's place, and over
 * it the grade there, in the ink's color (the road under it says how steep
 * by its own). The
 * road moves under the mark. It is the foot of the ride's panel (#551); the
 * grade stands out of the strip's top, over the panel. Nothing for a course
 * without heights. */
export function RoadAhead({ sim }: { sim: SimLive }) {
  const t = useT();
  const { track } = useSimTrack(sim);
  const profile = track?.has_elevation ? track.profile : null;
  const bands = useMemo(() => (profile ? gradeBands(profile) : []), [profile]);
  const at = sim.distance_m;
  if (!profile) return null;
  const { low, span, rider } = stretchAt(profile, at);
  const sx = 100 / (BEHIND_M + AHEAD_M);
  const sy = (100 - GROUND - HEADROOM) / span;
  return (
    <div className="relative h-14 shrink-0">
      <svg viewBox="0 0 100 100" preserveAspectRatio="none" className="absolute inset-0 w-full h-full" role="img" aria-label={t("training.view.roadAhead")}>
        {/* Drawn in metres, then moved and scaled as one: a glide between two
            reports is the browser's, not a frame loop of ours. */}
        <g
          data-testid="road"
          style={{
            transform: `translate(${(BEHIND_M - at) * sx}px, ${100 - GROUND + low * sy}px) scale(${sx}, ${sy})`,
            transition: `transform ${GLIDE}`,
          }}
        >
          {bands.map((band) => {
            const d = bandPath(profile, band, at);
            return d && <path key={band.from} d={d} style={{ fill: categoryColor(band.category) }} />;
          })}
        </g>
      </svg>
      <div
        data-testid="mark"
        className="absolute flex flex-col items-center -translate-x-1/2 -translate-y-full"
        style={{ left: `${RIDER_X}%`, top: `${100 - GROUND - rider * (100 - GROUND - HEADROOM)}%`, transition: `top ${GLIDE}` }}
      >
        <span
          role="group"
          aria-label={t("training.sim.grade")}
          className="mb-0.5 text-xl @2xl:text-2xl font-bold leading-none tabular-nums whitespace-nowrap"
        >
          {formatGrade(sim.grade_pct)}
        </span>
        <span data-testid="arrow" className="h-0 w-0 border-x-[6px] border-t-[9px] border-x-transparent border-t-ink" />
      </div>
    </div>
  );
}
