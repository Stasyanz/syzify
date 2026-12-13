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
 * with the rider's mark on it. The road moves under the mark. Nothing for a
 * course without heights. */
export function RoadAhead({ sim }: { sim: SimLive }) {
  const t = useT();
  const { track } = useSimTrack(sim);
  const profile = track?.has_elevation ? track.profile : null;
  const bands = useMemo(() => (profile ? gradeBands(profile) : []), [profile]);
  if (!profile || bands.length === 0) return null;
  const at = sim.distance_m;
  const { low, span, rider } = stretchAt(profile, at);
  const sx = 100 / (BEHIND_M + AHEAD_M);
  const sy = (100 - GROUND - HEADROOM) / span;
  return (
    <div className="relative h-24 rounded-card overflow-hidden bg-bg/75 backdrop-blur" role="img" aria-label={t("training.view.roadAhead")}>
      <svg viewBox="0 0 100 100" preserveAspectRatio="none" className="absolute inset-0 w-full h-full">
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
        <span className="rounded-field bg-ink text-bg px-2 py-0.5 text-sm font-bold tabular-nums whitespace-nowrap shadow">{formatGrade(sim.grade_pct)}</span>
        <span className="w-1 h-2 bg-ink" />
      </div>
    </div>
  );
}
