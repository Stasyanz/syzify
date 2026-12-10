import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/tauri";
import { errorText } from "../../lib/errors";
import { formatNumber, useT } from "../../lib/i18n";
import { fromHeight, fromWeight, heightUnit, toHeight, toWeight, unitLabel, useUnits, weightUnit } from "../../lib/units";
import { useToastStore } from "../../stores/toastStore";
import type { RiderProfile as RiderProfileData } from "../../lib/types";

const INPUT =
  "w-24 text-sm text-right bg-card border border-border-2 rounded-[9px] px-2.5 py-1.5 outline-none focus:border-accent";

/** A stored value as the field shows it, in the display unit: one decimal
 * at most, none when it is whole, the language's decimal mark. */
export function shownValue(value: number | null, toDisplay: (v: number) => number): string {
  if (value === null) return "";
  const rounded = Math.round(toDisplay(value) * 10) / 10;
  return formatNumber(rounded, Number.isInteger(rounded) ? 0 : 1);
}

/** The limits, in kg and cm — the backend's (`models/rider.rs`), which
 * refuses anything else. */
export const WEIGHT_KG = { min: 30, max: 250 };
export const HEIGHT_CM = { min: 120, max: 230 };

/** Limits in the display unit, inside the stored ones once converted back:
 * 67–551 lb, 48–90 in. */
export function shownRange(limits: { min: number; max: number }, toDisplay: (v: number) => number) {
  return { min: Math.ceil(toDisplay(limits.min) - 1e-9), max: Math.floor(toDisplay(limits.max) + 1e-9) };
}

/** A field's text as a number: empty is null (cleared), a comma reads as
 * the decimal mark, anything else that is not a number is undefined. */
export function parsedValue(text: string): number | null | undefined {
  const s = text.trim().replace(",", ".");
  if (s === "") return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : undefined;
}

/** Settings → Profile (#360): the rider's weight and height, for riding a
 * route on a smart trainer (SIM, #341). Shown and typed in the chosen
 * units, stored in kg and cm. */
export function RiderProfile() {
  const t = useT();
  // Re-render (and re-fill the fields) when the units change.
  const units = useUnits();
  const queryClient = useQueryClient();
  const addToast = useToastStore((s) => s.addToast);
  const { data, error: loadError } = useQuery({ queryKey: ["riderProfile"], queryFn: () => api.getRiderProfile() });
  // Nothing is typed or saved before the stored profile is there: saving
  // then would write over it with empty fields.
  const loaded = data !== undefined;
  const [weight, setWeight] = useState("");
  const [height, setHeight] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!data) return;
    setWeight(shownValue(data.weight_kg, toWeight));
    setHeight(shownValue(data.height_cm, toHeight));
  }, [data, units]);

  async function save() {
    // The button is off until the profile is there.
    const stored = data as RiderProfileData;
    const w = parsedValue(weight);
    const h = parsedValue(height);
    if (w === undefined || h === undefined) {
      setError(t("settings.profile.notANumber"));
      return;
    }
    // A field left as shown keeps the stored value exactly — 100 kg shown as
    // 220.5 lb would come back as 100.02 — and is not checked against the
    // shown limits, which are a little stricter than the stored ones (30 kg
    // is 66.1 lb, below 67).
    const weightKept = weight === shownValue(stored.weight_kg, toWeight);
    const heightKept = height === shownValue(stored.height_cm, toHeight);
    const wr = shownRange(WEIGHT_KG, toWeight);
    if (!weightKept && w !== null && (w < wr.min || w > wr.max)) {
      setError(t("settings.profile.weightRange", { min: wr.min, max: wr.max, unit: unitLabel(weightUnit()) }));
      return;
    }
    const hr = shownRange(HEIGHT_CM, toHeight);
    if (!heightKept && h !== null && (h < hr.min || h > hr.max)) {
      setError(t("settings.profile.heightRange", { min: hr.min, max: hr.max, unit: unitLabel(heightUnit()) }));
      return;
    }
    setError(null);
    setSaving(true);
    try {
      await api.setRiderProfile({
        weight_kg: weightKept ? stored.weight_kg : w === null ? null : fromWeight(w),
        height_cm: heightKept ? stored.height_cm : h === null ? null : fromHeight(h),
      });
      await queryClient.invalidateQueries({ queryKey: ["riderProfile"] });
      addToast("success", t("settings.profile.saved"));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="card" role="tabpanel" id="settings-panel-profile" aria-labelledby="settings-tab-profile">
      <div className="set-row">
        <div>
          <div className="sl">{t("settings.profile.title")}</div>
          <div className="sd">{t("settings.profile.hint")}</div>
        </div>
      </div>
      <div className="set-row">
        <div>
          <label className="sl" htmlFor="rider-weight">{t("settings.profile.weight")}</label>
          <div className="sd">{t("settings.profile.weightHint")}</div>
        </div>
        <div className="flex items-center gap-2">
          <input
            id="rider-weight"
            inputMode="decimal"
            disabled={!loaded}
            className={INPUT}
            value={weight}
            onChange={(e) => setWeight(e.target.value)}
          />
          <span className="text-sm text-muted">{unitLabel(weightUnit())}</span>
        </div>
      </div>
      <div className="set-row">
        <div>
          <label className="sl" htmlFor="rider-height">{t("settings.profile.height")}</label>
          <div className="sd">{t("settings.profile.heightHint")}</div>
        </div>
        <div className="flex items-center gap-2">
          <input
            id="rider-height"
            inputMode="decimal"
            disabled={!loaded}
            className={INPUT}
            value={height}
            onChange={(e) => setHeight(e.target.value)}
          />
          <span className="text-sm text-muted">{unitLabel(heightUnit())}</span>
        </div>
      </div>
      <div className="set-row">
        <div className="text-xs text-red-500" role="alert">
          {error ?? (loadError ? t("settings.profile.loadFailed", { error: errorText(loadError) }) : null)}
        </div>
        <button type="button" className="btn" onClick={() => void save()} disabled={!loaded || saving}>
          {t("settings.profile.save")}
        </button>
      </div>
    </section>
  );
}
