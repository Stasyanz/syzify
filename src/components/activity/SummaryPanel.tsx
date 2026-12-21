import { elevationIsNoise, type Activity } from "../../lib/types";
import {
  formatDistance,
  formatDuration,
  formatPaceOrSpeed,
  avgPaceOrSpeedLabel,
  avgMaxPaceOrSpeedLabel,
  avgWithMax,
  maxBeside,
  paceOrSpeedLabel,
  formatPower,
  splitValueUnit,
  formatElevation,
  formatHR,
  formatWhole,
} from "../../lib/format";
import { useUnits } from "../../lib/units";
import { useT } from "../../lib/i18n";
import { SatelliteDish } from "lucide-react";
import { CornerRings } from "../brand/CornerRings";

interface Props {
  activity: Activity;
  /** Time the track spent without a GPS fix (`secondsWithoutGps`). */
  noGpsSeconds?: number;
}

/** Below a minute without GPS the hole in the map is too short to mention. */
const NO_GPS_NOTE_MIN_S = 60;

/** A tile: its name, the value and its unit, and the full name where the tile's own is short. */
interface Tile {
  label: string;
  value: string;
  unit?: string;
  tip?: string;
}

export function SummaryPanel({ activity, noGpsSeconds = 0 }: Props) {
  useUnits();
  const t = useT();

  // Order + labels mirror the design's activity summary (Distance, Duration,
  // Pace/Speed, Avg/Max HR, Power, Calories, Elev Gain). HR / power /
  // calories tiles are dropped when the activity has no such data. Speed,
  // heart rate and power show the maximum after the average (#538): the
  // tile is then named shortly ("Speed"), a pair's full name being wider
  // than a tile, and says the full one as its tip. With no maximum, the
  // average alone under its old name.
  const sport = activity.sport_type;
  /** A tile of an average, with the maximum after it if one is to show. */
  const pair = (avg: number | null, max: number | null, format: (v: number | null) => string, alone: string, short: string, full: string): Tile => {
    const top = maxBeside(avg, max);
    return top == null
      ? { label: alone, ...splitValueUnit(format(avg)) }
      : { label: short, tip: full, ...avgWithMax(format(avg), format(top)) };
  };
  const metrics: Tile[] = [
    { label: t("common.distance"), ...splitValueUnit(formatDistance(activity.distance_m)) },
    { label: t("common.duration"), ...splitValueUnit(formatDuration(activity.duration_s)) },
    pair(activity.avg_speed_mps, activity.max_speed_mps, (v) => formatPaceOrSpeed(sport, v), avgPaceOrSpeedLabel(sport, t), paceOrSpeedLabel(sport, t), avgMaxPaceOrSpeedLabel(sport, t)),
  ];
  if (activity.avg_hr != null) {
    metrics.push(pair(activity.avg_hr, activity.max_hr, formatHR, t("common.avgHr"), t("common.heartRate"), t("common.avgMaxHr")));
  }
  if (activity.avg_power_w != null) {
    metrics.push(pair(activity.avg_power_w, activity.max_power_w, formatPower, t("common.avgPower"), t("common.power"), t("common.avgMaxPower")));
  }
  if (activity.calories != null) {
    metrics.push({ label: t("common.calories"), ...splitValueUnit(formatWhole(activity.calories, "kcal")) });
  }
  // Swim "elevation gain" is GPS/pressure noise, a trainer's is barometer
  // drift — no tile for either. The last tile (#538).
  if (!elevationIsNoise(activity.sport_type)) {
    metrics.push({ label: t("common.elevGain"), ...splitValueUnit(formatElevation(activity.elev_gain_m)) });
  }

  const tiles = (
    <div className="grid grid-cols-[repeat(auto-fit,minmax(9.25rem,1fr))] gap-3">
      {metrics.map(({ label, value, unit, tip }, i) => {
        // The tip hangs below the tile, so the tile cuts nothing off: the rings are cut by a box of their
        // own. The last tile's tip keeps to the window's edge.
        return (
          <div
            key={label}
            data-tip={tip}
            className={`relative bg-card border border-border rounded-xl px-3 py-4${i === metrics.length - 1 ? " tip-left" : ""}`}
          >
            <div className="pointer-events-none absolute inset-0 overflow-hidden rounded-xl">
              <CornerRings />
            </div>
            <div className="relative text-xs text-faint uppercase tracking-wide truncate">{label}</div>
            <div className="relative mt-1.5 text-lg font-num font-semibold text-ink leading-none whitespace-nowrap">
              {value}
              {unit && <span className="ml-1 text-sm font-normal text-muted">{unit}</span>}
            </div>
          </div>
        );
      })}
    </div>
  );
  if (noGpsSeconds < NO_GPS_NOTE_MIN_S) return tiles;
  return (
    <div className="space-y-2">
      {tiles}
      <p className="flex items-center gap-1.5 text-xs text-muted">
        <SatelliteDish size={14} aria-hidden className="shrink-0" />
        {t("activity.summary.noGps", { count: Math.round(noGpsSeconds / 60) })}
      </p>
    </div>
  );
}
