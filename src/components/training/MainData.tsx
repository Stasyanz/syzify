import { useMemo } from "react";
import { Cog, Flag, HeartPulse, Mountain, RotateCw, TrendingUp, type LucideIcon } from "lucide-react";
import { formatDistance, formatDuration, formatElevation, formatGrade, formatSpeed } from "../../lib/format";
import { formatNumber, formatPercent, useT } from "../../lib/i18n";
import { powerZone } from "../../lib/training";
import type { SimLive, TrainingLive } from "../../lib/types";
import { unitLabel } from "../../lib/units";
import { COGGAN_FTP_FACTORS, POWER_ZONE_COLORS } from "../activity/chartZones";
import { climbedTo } from "./gradeBands";
import { RoadAhead } from "./RoadAhead";
import { useSimTrack } from "./useSimTrack";

/** The marks of the ring about the power. */
const MARKS = 48;
/** The ring is a gauge's, open at the foot: its marks go this far round from
 * the lower left to the lower right, degrees. The opening is where the road
 * ahead passes, and its ends stand clear of it. */
const SWEEP = 240;
/** The ring is all lit at this share of the FTP: its last marks are Z7's. */
const RING_FULL = 1.8;
/** Each mark's color once lit: its own power zone's, by the share of the FTP
 * it stands for, so the ring fills from Z1's green round to Z7's dark red. */
const MARK_COLORS = Array.from({ length: MARKS }, (_, i) => {
  const share = ((i + 1) / MARKS) * RING_FULL;
  const zone = COGGAN_FTP_FACTORS.findIndex((ceiling) => share <= ceiling);
  return POWER_ZONE_COLORS[zone < 0 ? COGGAN_FTP_FACTORS.length : zone];
});

/** Sized by the panel's own width (a container), not the window's: the
 * panel stands between two blocks. */
const BIG = "text-xl @xl:text-2xl @2xl:text-3xl @3xl:text-4xl font-bold tabular-nums whitespace-nowrap";
/** Read from the saddle, a metre and more from the screen: no smaller than this. */
const SMALL = "flex items-center gap-1.5 text-sm @2xl:text-lg font-semibold text-ink/80 tabular-nums whitespace-nowrap";

/** A small number of the panel, named for a screen reader and by its sign. */
function Small({ label, icon: Icon, value, split = false }: { label: string; icon?: LucideIcon; value: string; /** Set off from the one before it. */ split?: boolean }) {
  return (
    <span role="group" aria-label={label} className={`${SMALL} ${split ? "border-l border-border-2 pl-2" : ""}`}>
      {Icon && <Icon className="h-[1em] w-[1em] shrink-0" aria-hidden="true" />}
      {value}
    </span>
  );
}

/** The ride's numbers full screen (#551), one panel at the top, as high as
 * the blocks at its sides. In its middle the power, in a gauge's ring of
 * marks as high as the panel and open at the foot: the ink's color, they
 * take their zones' colors up to the power's share of the FTP; the heart
 * rate and the cadence over the number. Level with the ring's middle, the speed at the left and
 * the distance at the right, each with small numbers over it (the ride's
 * time; the height and the metres climbed) and under it (the grade; the
 * virtual gear and the way left). Along the foot the road ahead, through
 * the ring's opening. */
export function MainData({ live, sim, ftp, weightKg }: { live: TrainingLive; sim: SimLive; ftp: number | null; /** The rider's weight, for watts a kilogram. */ weightKg: number | null }) {
  const t = useT();
  const { track } = useSimTrack(sim);
  const profile = track?.has_elevation ? track.profile : null;
  const climbed = useMemo(() => (profile ? climbedTo(profile, sim.distance_m) : null), [profile, sim.distance_m]);
  const zone = powerZone(live.watts, ftp);
  const share = zone != null && live.watts != null && ftp ? live.watts / ftp : null;
  // A mark is lit once the power has reached the share it stands for, not half a mark before: the last one lit
  // is never of a zone over the rider's own. (The hair added is for a share that is a mark's to the last digit.)
  const lit = share == null ? 0 : Math.floor(Math.min(share / RING_FULL, 1) * MARKS + 1e-9);
  const workout = live.workout && !live.workout.done ? live.workout : null;
  const gears = sim.gears?.gear != null ? sim.gears : null;
  return (
    <div className="@container relative h-56 overflow-hidden rounded-card bg-bg/75 backdrop-blur">
      <div className="absolute inset-x-0 bottom-0">
        <RoadAhead sim={sim} />
      </div>
      <div className="relative grid h-full grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] gap-3 px-5">
        {/* The big number on the ring's middle line, whatever stands over and under it. */}
        <div className="relative">
          <div className="absolute left-0 top-1/2 -translate-y-1/2">
            <div className="absolute bottom-full left-0 mb-1 flex gap-2">
              <Small label={t("training.metric.time")} value={formatDuration(live.ride_s)} />
              {workout && <Small label={t("training.metric.workoutLeft")} value={formatDuration(workout.total_s - workout.elapsed_s)} split />}
            </div>
            <div role="group" aria-label={t("training.metric.speed")} className={BIG}>
              {formatSpeed(sim.speed_kmh / 3.6)}
            </div>
            <div role="group" aria-label={t("training.sim.grade")} className="absolute left-0 top-full mt-1 text-xl @2xl:text-2xl font-bold tabular-nums whitespace-nowrap">
              {formatGrade(sim.grade_pct)}
            </div>
          </div>
        </div>
        <div className="relative h-56 w-56 shrink-0">
          {/* With an FTP the ring stands, lit or not: power lost for a moment must not take it away. */}
          {ftp != null && ftp > 0 && (
            <svg
              viewBox="-50 -50 100 100"
              className="absolute inset-0 h-full w-full"
              role="img"
              aria-hidden={share == null}
              aria-label={share != null && zone != null ? t("training.zone", { zone, share: formatPercent(share * 100, 0) }) : undefined}
            >
              {Array.from({ length: MARKS }, (_, i) => (
                <line
                  key={i}
                  y1="-40"
                  y2="-48"
                  transform={`rotate(${(i * SWEEP) / (MARKS - 1) - SWEEP / 2})`}
                  strokeWidth="2.2"
                  strokeLinecap="round"
                  className={i < lit ? undefined : "stroke-ink/85"}
                  style={i < lit ? { stroke: MARK_COLORS[i] } : undefined}
                />
              ))}
            </svg>
          )}
          <div className="absolute inset-0 flex flex-col items-center justify-center">
            <div className="flex gap-2">
              <Small label={t("training.metric.heartRate")} icon={HeartPulse} value={live.heart_rate == null ? "--" : formatNumber(live.heart_rate)} />
              <Small label={t("training.metric.cadence")} icon={RotateCw} value={live.cadence_rpm == null ? "--" : formatNumber(live.cadence_rpm)} />
            </div>
            <div role="group" aria-label={t("training.metric.power")} className="text-6xl font-bold tabular-nums leading-none">
              {live.watts == null ? "--" : formatNumber(live.watts)}
            </div>
            <span className={SMALL}>{live.watts != null && weightKg ? t("training.metric.wkg", { value: formatNumber(live.watts / weightKg, 1) }) : unitLabel("W")}</span>
          </div>
        </div>
        <div className="relative">
          <div className="absolute right-0 top-1/2 -translate-y-1/2">
            <div className="absolute bottom-full right-0 mb-1 flex gap-2">
              <Small label={t("training.metric.altitude")} icon={Mountain} value={formatElevation(sim.elevation_m)} />
              {climbed != null && <Small label={t("training.metric.climbed")} icon={TrendingUp} value={formatElevation(climbed)} split />}
            </div>
            <div role="group" aria-label={t("training.metric.distance")} className={BIG}>
              {formatDistance(live.distance_m)}
            </div>
            <div className="absolute right-0 top-full mt-1 flex gap-3">
              {gears && <Small label={t("training.sim.gears")} icon={Cog} value={`${gears.gear}/${gears.count}`} />}
              <Small label={t("training.sim.left")} icon={Flag} value={formatDistance(sim.distance_left_m)} />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
