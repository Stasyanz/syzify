import { protocolBase } from "../../lib/protocolUrl";
import { useRideViewStore, type SatelliteRefusal } from "../../stores/rideViewStore";

/** The scheme the 3D view's sources name their tiles by. */
export const TILE_SCHEME = "syzify-tile";

/** A tile for the 3D view (#408), from the app's own tile:// protocol and its
 * cache. MapLibre loads terrain from its worker, and WebKit hands a worker's
 * request for tile:// to nobody (status 0); a protocol of MapLibre's own runs
 * on the main thread, where tile:// answers. */
export async function loadTile(params: { url: string }, abort: AbortController): Promise<{ data: ArrayBuffer }> {
  const url = `${params.url.replace(`${TILE_SCHEME}://`, protocolBase("tile"))}.png`;
  const res = await fetch(url, { signal: abort.signal });
  // Only the satellite is refused (#418): its key, not this one tile.
  if (res.status === 403) useRideViewStore.getState().refuseSatellite((await res.json()) as SatelliteRefusal);
  if (!res.ok) throw new Error(`tile ${res.status}: ${url}`);
  return { data: await res.arrayBuffer() };
}
