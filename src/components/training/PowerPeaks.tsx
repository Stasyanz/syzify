import { formatPower } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { powerZone } from "../../lib/training";
import { POWER_ZONE_COLORS } from "../activity/chartZones";

/** The times the ride's best power is kept over, seconds: the backend's
 * `PEAK_WINDOWS`, in its order. */
export const PEAK_WINDOWS_S = [5, 60, 300, 1200, 3600];

/** The ride's best average power so far over each time (#551): a bar as
 * long as its share of the best of them, in its power zone's color where
 * the FTP is known; nothing yet for a time the ride has not lasted. Counted
 * as the saved activity's power curve is: a pause is in a window, as 0 W. And the
 * ride's average power over them. A square as high as the small map across
 * the screen from it, its letters large enough to read from the saddle. */
export function PowerPeaks({ peakW, avgWatts, ftp }: { /** By `PEAK_WINDOWS_S`. */ peakW: (number | null)[]; avgWatts: number | null; ftp: number | null }) {
  const t = useT();
  const most = Math.max(...peakW.map((w) => w ?? 0), 1);
  const times = [
    t("training.peaks.seconds", { n: 5 }),
    t("training.peaks.minutes", { n: 1 }),
    t("training.peaks.minutes", { n: 5 }),
    t("training.peaks.minutes", { n: 20 }),
    t("training.peaks.hour"),
  ];
  return (
    <section className="flex h-56 w-56 flex-col justify-between rounded-card bg-bg/75 px-4 py-2.5 backdrop-blur" aria-label={t("training.peaks.title")}>
      <div className="flex items-baseline justify-between gap-2 text-sm font-medium text-ink/80">
        <span>{t("training.peaks.title")}</span>
        <span role="group" aria-label={t("training.metric.avgPower")} className="text-base font-semibold tabular-nums text-ink">
          {formatPower(avgWatts)}
        </span>
      </div>
      <ol className="m-0 flex grow list-none flex-col justify-around p-0">
        {PEAK_WINDOWS_S.map((seconds, i) => {
          const watts = peakW[i] ?? null;
          const zone = powerZone(watts, ftp);
          return (
            // The bar under the line, not beside it: the block's width is the letters'.
            <li key={seconds} className="relative flex items-baseline justify-between gap-2 pb-1 tabular-nums">
              <span className="whitespace-nowrap text-base font-medium text-ink/80">{times[i]}</span>
              <span className="text-lg font-bold">{formatPower(watts)}</span>
              <span className="absolute inset-x-0 bottom-0 h-1 overflow-hidden rounded-full bg-border-2/40">
                <span className="block h-full rounded-full bg-accent" style={{ width: `${((watts ?? 0) / most) * 100}%`, background: zone == null ? undefined : POWER_ZONE_COLORS[zone - 1] }} />
              </span>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
