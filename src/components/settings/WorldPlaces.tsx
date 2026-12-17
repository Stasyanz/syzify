import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/tauri";
import { errorText } from "../../lib/errors";
import { useT } from "../../lib/i18n";
import { Toggle } from "../ui/Toggle";

/** The setting the backend reads before it asks for a tile of places. */
export const WORLD_PLACES_SETTING = "world.places_enabled";

/** Whether the generated 3D world may ask OpenStreetMap what stands where
 * along a course (#436). Off until the user says so: a tile's address tells
 * its server where the course is. The row is shown in a development build
 * only, as the world itself is, until the world is offered to everyone (#441). */
export function WorldPlaces() {
  const t = useT();
  const qc = useQueryClient();
  const { data: stored, error } = useQuery({ queryKey: ["setting", WORLD_PLACES_SETTING], queryFn: () => api.getSetting(WORLD_PLACES_SETTING), enabled: import.meta.env.DEV });
  const on = stored === "true";
  const set = useMutation({
    mutationFn: (next: boolean) => api.setSetting(WORLD_PLACES_SETTING, next ? "true" : "false"),
    onSettled: () => void qc.invalidateQueries({ queryKey: ["setting", WORLD_PLACES_SETTING] }),
  });
  if (!import.meta.env.DEV) return null;
  const failed = set.error ?? error;
  return (
    <div className="set-row">
      <div>
        <div className="sl">{t("settings.world.places")}</div>
        <div className="sd">{t("settings.world.placesHint")}</div>
        {failed != null && (
          <div className="sd text-danger" role="alert">
            {errorText(failed)}
          </div>
        )}
      </div>
      <Toggle on={on} onToggle={() => set.mutate(!on)} ariaLabel={t("settings.world.places")} />
    </div>
  );
}
