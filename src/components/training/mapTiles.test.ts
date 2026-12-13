import { afterEach, describe, expect, it, vi } from "vitest";
import { protocolBase } from "../../lib/protocolUrl";
import { useRideViewStore } from "../../stores/rideViewStore";
import { loadTile } from "./mapTiles";

afterEach(() => vi.unstubAllGlobals());

describe("loadTile (#408)", () => {
  it("asks the app's tile protocol, and gives up with MapLibre", async () => {
    const data = new ArrayBuffer(4);
    const fetched = vi.fn().mockResolvedValue({ ok: true, arrayBuffer: () => Promise.resolve(data) });
    vi.stubGlobal("fetch", fetched);
    const abort = new AbortController();
    expect(await loadTile({ url: "syzify-tile://dem/12/34/56" }, abort)).toEqual({ data });
    expect(fetched).toHaveBeenCalledWith(`${protocolBase("tile")}dem/12/34/56.png`, { signal: abort.signal });
  });

  it("refuses a tile that did not come", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 404 }));
    await expect(loadTile({ url: "syzify-tile://osm/1/2/3" }, new AbortController())).rejects.toThrow("tile 404");
  });

  it("takes the view off the satellite when its key is refused (#418)", async () => {
    useRideViewStore.setState({ satellite: true, satelliteRefusal: null });
    const refusal = { code: 498, message: "Token Invalid." };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 403, json: () => Promise.resolve(refusal) }));
    await expect(loadTile({ url: "syzify-tile://esri/1/2/3" }, new AbortController())).rejects.toThrow("tile 403");
    expect(useRideViewStore.getState()).toMatchObject({ satellite: false, satelliteRefusal: refusal });
  });
});
