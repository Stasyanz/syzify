import { useMemo, type CSSProperties, type SVGProps } from "react";
import { Cog, Gauge, HeartPulse, Mountain, RotateCw, Timer, TrendingUp, type LucideIcon } from "lucide-react";
import { formatDistance, formatDuration, formatElevation, formatSpeed } from "../../lib/format";
import { formatNumber, formatPercent, useT } from "../../lib/i18n";
import { powerZone } from "../../lib/training";
import type { SimLive, TimeInZone, TrainingLive } from "../../lib/types";
import { unitLabel } from "../../lib/units";
import { COGGAN_FTP_FACTORS, HR_ZONE_COLORS, POWER_ZONE_COLORS, hrZoneRanges, zoneColorFor } from "../activity/chartZones";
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

/** A zone's darkest red is not read on the dark panel by itself: a number in it is lined in the ink's color
 * (`ink-lined`, App.css). The power's last zone, and the heart rate's. */
const LINED = "ink-lined";
const LAST_POWER_ZONE = POWER_ZONE_COLORS.indexOf("#8e1a0e") + 1;
const HOTTEST_HR = HR_ZONE_COLORS[HR_ZONE_COLORS.length - 1];

/** Sized by the panel's own width (a container), not the window's: the
 * panel stands between two blocks. */
const BIG = "text-xl @xl:text-2xl @2xl:text-3xl @3xl:text-4xl font-bold tabular-nums whitespace-nowrap";
/** Read from the saddle, a metre and more from the screen: no smaller than this. */
const SMALL_BASE = "flex items-center gap-1.5 font-semibold text-ink/80 tabular-nums whitespace-nowrap";
const SMALL = `${SMALL_BASE} text-sm @2xl:text-lg`;
/** The rows over the big numbers: as large as they are on a wide panel, they fill its upper corners;
 * a step smaller on a narrower one, where two numbers side by side would reach the ring. */
const LARGER = "flex items-center gap-1.5 text-lg @2xl:text-2xl @3xl:text-3xl @4xl:text-4xl font-bold tabular-nums whitespace-nowrap";
/** A side of the panel: the big number on the ring's middle line, whatever
 * stands over and under it (the rows over and under are as high as each
 * other), and what stands over it midway between the panel's top and it. */
const SIDE = "grid h-full grid-rows-[minmax(0,1fr)_auto_minmax(0,1fr)]";

/** A road going away, the sign of the way ridden: the icon set has none. Drawn as its signs are. */
function RoadSign(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" {...props}>
      <path d="M4 21 9 3" />
      <path d="M20 21 15 3" />
      <path d="M12 5v2" />
      <path d="M12 11v3" />
      <path d="M12 18v3" />
    </svg>
  );
}

/** A small number of the panel, named for a screen reader and by its sign. */
function Small({
  label,
  icon: Icon,
  value,
  split = false,
  color,
  large = false,
}: {
  label: string;
  icon?: LucideIcon;
  value: string;
  /** Set off from the one before it. */
  split?: boolean;
  /** The number's color: its zone's. The sign keeps the ink's. */
  color?: string;
  /** One of the rows over the big numbers, read first after them. */
  large?: boolean;
}) {
  return (
    <span role="group" aria-label={label} className={`${large ? LARGER : SMALL} ${split ? "border-l border-border-2 pl-2" : ""}`}>
      {Icon && <Icon className="h-[1em] w-[1em] shrink-0" aria-hidden="true" />}
      {color ? (
        <span style={{ color }} className={color === HOTTEST_HR ? LINED : undefined}>
          {value}
        </span>
      ) : (
        value
      )}
    </span>
  );
}

/** The ride's numbers full screen (#551), one panel at the top, as high as
 * the blocks at its sides. In its middle the power, in its zone's color, in
 * a gauge's ring of marks as high as the panel and open at the foot: not
 * seen at rest, they take their zones' colors up to the power's share of
 * the FTP, and past the ring's end the whole ring beats; the heart rate, in
 * its zone's color, and the cadence over the number. Level with the ring's
 * middle, the speed at the left and the distance at the right, each under a
 * row of its own type (the ride's time and the virtual gear; the height and
 * the metres climbed). Along the foot the road ahead, through the ring's
 * opening, which says the grade. */
export function MainData({
  live,
  sim,
  ftp,
  weightKg,
  hrZones,
}: {
  live: TrainingLive;
  sim: SimLive;
  ftp: number | null;
  /** The rider's weight, for watts a kilogram. */
  weightKg: number | null;
  /** The HR zones the saved ride will be read by, as an activity's rows; none known: the page's own fallback. */
  hrZones: TimeInZone[];
}) {
  const t = useT();
  const { track } = useSimTrack(sim);
  const profile = track?.has_elevation ? track.profile : null;
  const climbed = useMemo(() => (profile ? climbedTo(profile, sim.distance_m) : null), [profile, sim.distance_m]);
  // The heart rate in its zone's color, by the ranges the saved ride's page will draw.
  const hrRanges = useMemo(() => hrZoneRanges(hrZones), [hrZones]);
  const zone = powerZone(live.watts, ftp);
  const share = zone != null && live.watts != null && ftp ? live.watts / ftp : null;
  // A mark is lit once the power has reached the share it stands for, not half a mark before: the last one lit
  // is never of a zone over the rider's own. (The hair added is for a share that is a mark's to the last digit.)
  const lit = share == null ? 0 : Math.floor(Math.min(share / RING_FULL, 1) * MARKS + 1e-9);
  // Past the ring's end there is nothing more to light: the whole ring beats, a sprint's sign, its marks from
  // Z7's dark red to the ink's color and back, thicker and a little larger at the beat (`ring-beat`, App.css).
  const full = lit === MARKS;
  const gears = sim.gears?.gear != null ? sim.gears : null;
  return (
    <div className="@container relative h-56 overflow-hidden rounded-card bg-bg/75 backdrop-blur">
      <div className="absolute inset-x-0 bottom-0">
        <RoadAhead sim={sim} />
      </div>
      <div className="relative grid h-full grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] gap-3 px-5">
        <div className={`${SIDE} justify-items-start`}>
          <div className="flex items-center gap-2">
            <Small label={t("training.metric.time")} icon={Timer} value={formatDuration(live.ride_s)} large />
            {gears && <Small label={t("training.sim.gears")} icon={Cog} value={`${gears.gear}/${gears.count}`} split large />}
          </div>
          <div role="group" aria-label={t("training.metric.speed")} className={`${BIG} flex items-center gap-2`}>
            <Gauge className="h-[0.8em] w-[0.8em] shrink-0" aria-hidden="true" />
            {formatSpeed(sim.speed_kmh / 3.6)}
          </div>
        </div>
        <div className="relative h-56 w-56 shrink-0">
          {/* With an FTP the ring stands, lit or not: power lost for a moment must not take it away. */}
          {ftp != null && ftp > 0 && (
            <svg
              viewBox="-50 -50 100 100"
              className={`absolute inset-0 h-full w-full ${full ? "ring-beat" : ""}`}
              style={full ? ({ "--beat": POWER_ZONE_COLORS[6] } as CSSProperties) : undefined}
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
                  // Unlit, a mark is not seen: at rest there is no ring, only the watts.
                  className={i < lit ? undefined : "stroke-transparent"}
                  style={i < lit ? { stroke: full ? POWER_ZONE_COLORS[6] : MARK_COLORS[i] } : undefined}
                />
              ))}
            </svg>
          )}
          <div className="absolute inset-0 flex flex-col items-center justify-center">
            <div className="flex gap-2">
              <Small
                label={t("training.metric.heartRate")}
                icon={HeartPulse}
                value={live.heart_rate == null ? "--" : formatNumber(live.heart_rate)}
                color={live.heart_rate == null ? undefined : zoneColorFor(live.heart_rate, hrRanges)}
              />
              <Small label={t("training.metric.cadence")} icon={RotateCw} value={live.cadence_rpm == null ? "--" : formatNumber(live.cadence_rpm)} />
            </div>
            {/* The watts in their zone's color, as the ring's last lit mark: lined in the last zone's dark
                red, and with the ring beating, beating with it, larger (`watts-beat`, App.css). */}
            <div
              role="group"
              aria-label={t("training.metric.power")}
              className={`text-6xl font-bold tabular-nums leading-none ${zone === LAST_POWER_ZONE ? LINED : ""} ${full ? "watts-beat" : ""}`}
              style={zone != null ? { color: POWER_ZONE_COLORS[zone - 1] } : undefined}
            >
              {live.watts == null ? "--" : formatNumber(live.watts)}
            </div>
            <span className={SMALL}>{live.watts != null && weightKg ? t("training.metric.wkg", { value: formatNumber(live.watts / weightKg, 1) }) : unitLabel("W")}</span>
          </div>
        </div>
        <div className={`${SIDE} justify-items-end`}>
          <div className="flex items-center gap-2">
            <Small label={t("training.metric.altitude")} icon={Mountain} value={formatElevation(sim.elevation_m)} large />
            {climbed != null && <Small label={t("training.metric.climbed")} icon={TrendingUp} value={formatElevation(climbed)} split large />}
          </div>
          <div role="group" aria-label={t("training.metric.distance")} className={`${BIG} flex items-center gap-2`}>
            <RoadSign className="h-[0.8em] w-[0.8em] shrink-0" aria-hidden="true" data-testid="road-sign" />
            {formatDistance(live.distance_m)}
          </div>
        </div>
      </div>
    </div>
  );
}
