import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/tauri";
import { errorText } from "../../lib/errors";
import { useT } from "../../lib/i18n";
import { useSatelliteRefusal } from "../../stores/satelliteRefusalStore";

/** Where a key is made, on Esri's site. */
export const ESRI_ACCOUNT = "https://location.arcgis.com/";

/** The user's own key to Esri's satellite imagery (#418), for the maps and
 * the 3D ride view (#443). Checked with Esri before it is kept; never shown
 * again. */
export function SatelliteKey() {
  const t = useT();
  const qc = useQueryClient();
  const [text, setText] = useState("");
  const { data: known, error } = useQuery({ queryKey: ["satelliteKey"], queryFn: () => api.satelliteKeyKnown() });
  const set = useMutation({
    mutationFn: (key: string | null) => api.satelliteSetKey(key),
    onSuccess: () => {
      setText("");
      // Another key, or none: what Esri said of the last one is over.
      useSatelliteRefusal.getState().forget();
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ["satelliteKey"] });
      // Its tiles go with a key removed, some of them even if not all could.
      void qc.invalidateQueries({ queryKey: ["tileCacheInfo"] });
    },
  });
  const failed = set.error ?? error;
  return (
    <div className="set-row">
      <div>
        <div className="sl">{t("settings.satellite.title")}</div>
        <div className="sd">
          {known ? t("settings.satellite.kept") : t("settings.satellite.why")}{" "}
          {!known && (
            <a className="text-accent underline" href={ESRI_ACCOUNT}>
              {t("settings.satellite.account")}
            </a>
          )}
        </div>
        {failed != null && (
          <div className="sd text-danger" role="alert">
            {errorText(failed)}
          </div>
        )}
      </div>
      {known ? (
        <button type="button" className="btn ghost" disabled={set.isPending} onClick={() => set.mutate(null)}>
          {t("settings.satellite.remove")}
        </button>
      ) : (
        <form
          className="flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            set.mutate(text);
          }}
        >
          <input
            type="password"
            className="w-56 text-sm bg-card border border-border-2 rounded-[9px] px-3 py-2 outline-none focus:border-accent"
            aria-label={t("settings.satellite.field")}
            placeholder={t("settings.satellite.field")}
            value={text}
            onChange={(e) => setText(e.target.value)}
            spellCheck={false}
            autoComplete="off"
          />
          <button type="submit" className="btn ghost" disabled={set.isPending || text.trim() === ""}>
            {set.isPending ? t("settings.satellite.checking") : t("settings.satellite.save")}
          </button>
        </form>
      )}
    </div>
  );
}
