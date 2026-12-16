// @vitest-environment happy-dom
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";

let inApp = true;
vi.mock("../../lib/tauri", () => ({
  isTauri: () => inApp,
  api: {
    getSetting: vi.fn(async () => null),
    setSetting: vi.fn(async () => undefined),
    satelliteKeyKnown: vi.fn(async () => false),
  },
}));
const addToast = vi.fn();
vi.mock("../../stores/toastStore", () => ({
  useToastStore: (sel: (s: { addToast: typeof addToast }) => unknown) => sel({ addToast }),
}));

import { api } from "../../lib/tauri";
import { useLanguageStore } from "../../lib/i18n";
import { SATELLITE_CREDIT } from "../training/mapCredits";
import { LayerSwitcher, MAP_LAYERS, satelliteRefusal, tileUrl, useMapLayer } from "./mapLayers";
import { useSatelliteRefusal } from "../../stores/satelliteRefusalStore";

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

/** The layer hook with this saved layer and this key. */
function layerWith(saved: string | null, key: boolean) {
  vi.mocked(api.getSetting).mockResolvedValue(saved);
  vi.mocked(api.satelliteKeyKnown).mockResolvedValue(key);
  return renderHook(() => useMapLayer(), { wrapper });
}

const ids = (layers: readonly { id: string }[]) => layers.map((l) => l.id);

beforeEach(() => {
  inApp = true;
  addToast.mockReset();
  useSatelliteRefusal.getState().forget();
});

/** fetch, answering each call when the test lets it. */
function heldFetch() {
  const answers: Response[] = [];
  const waiting: (() => void)[] = [];
  const fetch = vi.fn(
    () =>
      new Promise<Response>((resolve) => {
        waiting.push(() => resolve(answers.shift()!));
      }),
  );
  vi.stubGlobal("fetch", fetch);
  const refusal = () => new Response(JSON.stringify({ code: 498, message: "Token Invalid." }), { status: 403 });
  return { fetch, answers, release: () => waiting.shift()!(), refusal };
}
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  useLanguageStore.getState().setPref("system");
});

describe("2D map layers (#443)", () => {
  it("asks the app for the satellite's tiles from the user's key's layer", () => {
    expect(tileUrl("satellite", true)).toBe("tile://localhost/esri/{z}/{x}/{y}.png");
    expect(tileUrl("topo", true)).toBe("tile://localhost/topo/{z}/{x}/{y}.png");
    // A browser has no key: never Esri's address without one.
    expect(tileUrl("topo", false)).toBe("https://tile.opentopomap.org/{z}/{x}/{y}.png");
    expect(tileUrl("satellite", false)).toBe("https://tile.openstreetmap.org/{z}/{x}/{y}.png");
    for (const { id } of MAP_LAYERS) expect(tileUrl(id, false)).not.toContain("arcgis");
  });

  it("offers the satellite only with the user's key", async () => {
    const without = layerWith(null, false);
    await waitFor(() => expect(api.satelliteKeyKnown).toHaveBeenCalled());
    expect(ids(without.result.current.layers)).toEqual(["osm", "topo", "cycling", "dark"]);

    const withKey = layerWith(null, true);
    await waitFor(() => expect(ids(withKey.result.current.layers)).toContain("satellite"));
  });

  it("shows the saved layer, and the map for a satellite it cannot show", async () => {
    const topo = layerWith("topo", false);
    await waitFor(() => expect(topo.result.current.layer).toBe("topo"));

    const satellite = layerWith("satellite", true);
    await waitFor(() => expect(satellite.result.current.layer).toBe("satellite"));
    expect(satellite.result.current.tiles).toMatchObject({
      url: "tile://localhost/esri/{z}/{x}/{y}.png",
      attribution: SATELLITE_CREDIT,
    });

    const noKey = layerWith("satellite", false);
    await waitFor(() => expect(api.satelliteKeyKnown).toHaveBeenCalled());
    expect(noKey.result.current.layer).toBe("osm");

    const unknown = layerWith("nonsense", true);
    await waitFor(() => expect(ids(unknown.result.current.layers)).toContain("satellite"));
    expect(unknown.result.current.layer).toBe("osm");
  });

  it("keeps no satellite outside the app, key or not", async () => {
    inApp = false;
    vi.mocked(api.satelliteKeyKnown).mockClear();
    const hook = layerWith("satellite", true);
    await waitFor(() => expect(api.getSetting).toHaveBeenCalled());
    await act(async () => {});
    expect(api.satelliteKeyKnown).not.toHaveBeenCalled();
    expect(ids(hook.result.current.layers)).not.toContain("satellite");
    expect(hook.result.current.layer).toBe("osm");
  });

  it("keeps the layer chosen", async () => {
    const hook = layerWith(null, true);
    await waitFor(() => expect(ids(hook.result.current.layers)).toContain("satellite"));
    act(() => hook.result.current.select("satellite"));
    expect(hook.result.current.layer).toBe("satellite");
    expect(api.setSetting).toHaveBeenCalledWith("map_layer", "satellite");
  });

  it("says a refused key once and goes back to the map", async () => {
    const answers: Response[] = [];
    let release: () => void = () => {};
    const fetch = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          release = () => resolve(answers.shift()!);
        }),
    );
    vi.stubGlobal("fetch", fetch);
    const hook = layerWith("satellite", true);
    await waitFor(() => expect(hook.result.current.layer).toBe("satellite"));

    // A tile merely missing is no refusal.
    answers.push(new Response("", { status: 404 }));
    act(() => hook.result.current.tiles.onTileError("tile://localhost/esri/1/0/0.png"));
    await act(async () => release());
    expect(hook.result.current.layer).toBe("satellite");

    // Every tile in sight fails at once: Esri is asked about one.
    answers.push(new Response(JSON.stringify({ code: 498, message: "Token Invalid." }), { status: 403 }));
    act(() => {
      hook.result.current.tiles.onTileError("tile://localhost/esri/1/0/1.png");
      hook.result.current.tiles.onTileError("tile://localhost/esri/1/1/1.png");
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    await act(async () => release());
    await waitFor(() => expect(hook.result.current.layer).toBe("osm"));
    expect(ids(hook.result.current.layers)).not.toContain("satellite");
    expect(addToast).toHaveBeenCalledTimes(1);
    expect(addToast.mock.calls[0][0]).toBe("warning");
    expect(addToast.mock.calls[0][1]).toContain("Esri");

    // Another layer's tiles failing ask nothing.
    act(() => hook.result.current.tiles.onTileError("tile://localhost/osm/1/0/0.png"));
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("knows a refused key on every map until a key is saved", async () => {
    const { fetch, answers, release, refusal } = heldFetch();
    const first = layerWith("satellite", true);
    await waitFor(() => expect(first.result.current.layer).toBe("satellite"));
    answers.push(refusal());
    act(() => first.result.current.tiles.onTileError("tile://localhost/esri/1/0/1.png"));
    await act(async () => release());
    await waitFor(() => expect(first.result.current.layer).toBe("osm"));
    first.unmount();

    // Another page's map: the map at once, nothing asked, nothing said again.
    const next = layerWith("satellite", true);
    await waitFor(() => expect(api.satelliteKeyKnown).toHaveBeenCalled());
    await act(async () => {});
    expect(next.result.current.layer).toBe("osm");
    expect(ids(next.result.current.layers)).not.toContain("satellite");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(addToast).toHaveBeenCalledTimes(1);

    act(() => useSatelliteRefusal.getState().forget());
    await waitFor(() => expect(next.result.current.layer).toBe("satellite"));
  });

  it("says nothing when the answer comes to a map gone or on another layer", async () => {
    const { answers, release, refusal } = heldFetch();
    const gone = layerWith("satellite", true);
    await waitFor(() => expect(gone.result.current.layer).toBe("satellite"));
    answers.push(refusal());
    act(() => gone.result.current.tiles.onTileError("tile://localhost/esri/1/0/1.png"));
    gone.unmount();
    await act(async () => release());
    expect(addToast).not.toHaveBeenCalled();
    expect(useSatelliteRefusal.getState().refused).toBe(true);

    act(() => useSatelliteRefusal.getState().forget());
    const moved = layerWith("satellite", true);
    await waitFor(() => expect(moved.result.current.layer).toBe("satellite"));
    answers.push(refusal());
    act(() => moved.result.current.tiles.onTileError("tile://localhost/esri/1/0/1.png"));
    act(() => moved.result.current.select("topo"));
    await act(async () => release());
    expect(addToast).not.toHaveBeenCalled();
    expect(moved.result.current.layer).toBe("topo");
  });

  it("takes no refusal of the key before for the key saved since", async () => {
    const { answers, release, refusal } = heldFetch();
    const hook = layerWith("satellite", true);
    await waitFor(() => expect(hook.result.current.layer).toBe("satellite"));
    answers.push(refusal());
    act(() => hook.result.current.tiles.onTileError("tile://localhost/esri/1/0/1.png"));
    // A new key saved while Esri was being asked about the old one.
    act(() => useSatelliteRefusal.getState().forget());
    await act(async () => release());
    expect(useSatelliteRefusal.getState().refused).toBe(false);
    expect(hook.result.current.layer).toBe("satellite");
  });

  it("reads a refusal only from the app's 403", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ code: 403, message: "over" }), { status: 403 })));
    expect(await satelliteRefusal("x")).toEqual({ code: 403, message: "over" });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>", { status: 200 })));
    expect(await satelliteRefusal("x")).toBeNull();
    // Words like Esri's under another status are no refusal of the key.
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ code: 498, message: "x" }), { status: 500 })));
    expect(await satelliteRefusal("x")).toBeNull();
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("offline"))));
    expect(await satelliteRefusal("x")).toBeNull();
  });

  it("lists the layers it is given, in the language", () => {
    useLanguageStore.getState().setPref("ru");
    const onSelect = vi.fn();
    render(<LayerSwitcher layers={MAP_LAYERS.filter((l) => l.id !== "satellite")} layer="topo" onSelect={onSelect} />);
    fireEvent.click(screen.getByTitle("Сменить слой карты"));
    expect(screen.queryByText("Спутниковая")).toBeNull();
    fireEvent.click(screen.getByText("Тёмная"));
    expect(onSelect).toHaveBeenCalledWith("dark");
    expect(screen.queryByText("Стандартная")).toBeNull();
    // The pointer over it opens it too, and away closes it.
    const box = screen.getByTitle("Сменить слой карты").parentElement!;
    fireEvent.mouseEnter(box);
    screen.getByText("Стандартная");
    fireEvent.mouseLeave(box);
    expect(screen.queryByText("Стандартная")).toBeNull();
  });
});
