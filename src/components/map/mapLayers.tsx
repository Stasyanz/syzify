import { useCallback, useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Map, Mountain, Bike, Satellite, Moon, Layers } from "lucide-react";
import { api, isTauri } from "../../lib/tauri";
import { protocolBase } from "../../lib/protocolUrl";
import { useT } from "../../lib/i18n";
import { useToastStore } from "../../stores/toastStore";
import type { SatelliteRefusal } from "../../stores/rideViewStore";
import { useSatelliteRefusal } from "../../stores/satelliteRefusalStore";
import { OSM_CREDIT, SATELLITE_CREDIT } from "../training/mapCredits";
import { satelliteRefusalText } from "../training/rideText";

/** The 2D maps' layers, an activity's and the library's. The name is the
 * layer's `common.map.layer.<id>` message. */
export const MAP_LAYERS = [
  { id: "osm", icon: Map },
  { id: "topo", icon: Mountain },
  { id: "cycling", icon: Bike },
  { id: "satellite", icon: Satellite },
  { id: "dark", icon: Moon },
] as const;

export type LayerId = (typeof MAP_LAYERS)[number]["id"];

/** Outside the app (a browser in development) tiles come straight from their
 * servers. No satellite there: Esri's imagery needs the user's key (#443). */
const BROWSER_TILE_URLS: Partial<Record<LayerId, string>> = {
  osm: "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
  topo: "https://tile.opentopomap.org/{z}/{x}/{y}.png",
  cycling: "https://a.tile-cyclosm.openstreetmap.fr/cyclosm/{z}/{x}/{y}.png",
  dark: "https://basemaps.cartocdn.com/dark_all/{z}/{x}/{y}@2x.png",
};

export const ATTRIBUTIONS: Record<LayerId, string> = {
  osm: OSM_CREDIT,
  topo: '&copy; <a href="https://opentopomap.org">OpenTopoMap</a>',
  cycling: '&copy; <a href="https://www.cyclosm.org">CyclOSM</a>',
  satellite: SATELLITE_CREDIT,
  dark: '&copy; <a href="https://carto.com">CartoDB</a>',
};

/** Where a layer's tiles are asked for. In the app the satellite is the 3D
 * view's layer, `esri`: the user's own key, its tiles kept as Esri allows. */
export function tileUrl(layer: LayerId, inApp = isTauri()): string {
  if (inApp) return `${protocolBase("tile")}${layer === "satellite" ? "esri" : layer}/{z}/{x}/{y}.png`;
  return BROWSER_TILE_URLS[layer] ?? (BROWSER_TILE_URLS.osm as string);
}

/** What Esri said, if a tile that did not come was its refusal of the key:
 * the app's tile server answers one with 403 and Esri's code and words. A
 * tile that is merely missing, or no network, is no refusal. */
export async function satelliteRefusal(src: string): Promise<SatelliteRefusal | null> {
  try {
    const res = await fetch(src);
    return res.status === 403 ? ((await res.json()) as SatelliteRefusal) : null;
  } catch {
    return null;
  }
}

/** The layer a 2D map shows, and the ones it offers. The satellite only with
 * the user's Esri key (#443); a saved choice of it without one shows the
 * map. A key Esri refuses is said once, by the map that found it while it
 * still shows the satellite, and the map is back on every map. */
export function useMapLayer() {
  const t = useT();
  const addToast = useToastStore((s) => s.addToast);
  const { data: saved } = useQuery({ queryKey: ["setting", "map_layer"], queryFn: () => api.getSetting("map_layer") });
  const { data: satelliteKey = false } = useQuery({
    queryKey: ["satelliteKey"],
    queryFn: () => api.satelliteKeyKnown(),
    enabled: isTauri(),
  });
  const [chosen, setChosen] = useState<LayerId | null>(null);
  const refused = useSatelliteRefusal((s) => s.refused);
  const checking = useRef(false);

  // Outside the app the key is never asked for, so there is no satellite.
  const layers = MAP_LAYERS.filter((l) => l.id !== "satellite" || (satelliteKey && !refused));
  const wanted = chosen ?? MAP_LAYERS.find((l) => l.id === saved)?.id ?? "osm";
  const layer: LayerId = layers.some((l) => l.id === wanted) ? wanted : "osm";
  // What is shown when an answer comes: none once the map is gone.
  const shown = useRef<LayerId | null>(layer);
  useEffect(() => {
    shown.current = layer;
    return () => {
      shown.current = null;
    };
  }, [layer]);

  const select = useCallback((id: LayerId) => {
    setChosen(id);
    api.setSetting("map_layer", id).catch(() => {});
  }, []);

  // One question at a time: a refused key fails every tile in sight at once.
  const onTileError = useCallback(
    (src: string) => {
      if (layer !== "satellite" || checking.current) return;
      checking.current = true;
      const asked = useSatelliteRefusal.getState().generation;
      void satelliteRefusal(src).then((refusal) => {
        checking.current = false;
        if (!refusal) return;
        useSatelliteRefusal.getState().refuse(asked);
        if (shown.current === "satellite") addToast("warning", satelliteRefusalText(refusal, t));
      });
    },
    [layer, addToast, t],
  );

  return { layers, layer, select, tiles: { url: tileUrl(layer), attribution: ATTRIBUTIONS[layer], onTileError } };
}

export function LayerSwitcher({
  layers,
  layer,
  onSelect,
}: {
  layers: readonly (typeof MAP_LAYERS)[number][];
  layer: LayerId;
  onSelect: (id: LayerId) => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);

  return (
    <div
      className="absolute top-2 right-12 z-[1000]"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      <button
        onClick={() => setOpen((o) => !o)}
        className="bg-card rounded-md shadow-md p-1.5 hover:bg-card-2 border border-border-2"
        title={t("common.map.changeLayer")}
      >
        <Layers size={18} className="text-muted" />
      </button>
      {open && (
        <div className="absolute top-0 right-0 bg-card rounded-md shadow-lg border border-border py-1 min-w-[140px]">
          {layers.map((l) => {
            const Icon = l.icon;
            const selected = l.id === layer;
            return (
              <button
                key={l.id}
                onClick={() => {
                  onSelect(l.id);
                  setOpen(false);
                }}
                className={`flex items-center gap-2 w-full px-3 py-1.5 text-left text-sm hover:bg-card-2 ${
                  selected ? "font-medium text-accent-2 bg-accent-soft" : "text-ink"
                }`}
              >
                <Icon size={14} />
                {t(`common.map.layer.${l.id}`)}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
