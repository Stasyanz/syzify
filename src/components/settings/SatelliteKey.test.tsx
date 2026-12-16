// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useLanguageStore } from "../../lib/i18n";

vi.mock("../../lib/tauri", () => ({ api: { satelliteKeyKnown: vi.fn(), satelliteSetKey: vi.fn() } }));

import { api } from "../../lib/tauri";
import { commandError } from "../../test/commandError";
import { ESRI_ACCOUNT, SatelliteKey } from "./SatelliteKey";
import { useSatelliteRefusal } from "../../stores/satelliteRefusalStore";

const mocked = vi.mocked(api);
function show() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const invalidated = vi.spyOn(client, "invalidateQueries");
  render(
    <QueryClientProvider client={client}>
      <SatelliteKey />
    </QueryClientProvider>,
  );
  return invalidated;
}

beforeEach(() => {
  vi.clearAllMocks();
  act(() => useLanguageStore.getState().setPref("en"));
});
afterEach(cleanup);

describe("SatelliteKey (#418)", () => {
  it("takes a key, checked, and then only offers to remove it", async () => {
    mocked.satelliteKeyKnown.mockResolvedValue(false);
    let taken = () => {};
    mocked.satelliteSetKey.mockReturnValueOnce(new Promise((done) => (taken = () => done(undefined))));
    const invalidated = show();
    const field = await screen.findByLabelText<HTMLInputElement>("Esri API key");
    // A secret: not shown as it is typed, nor remembered.
    expect([field.type, field.autocomplete]).toEqual(["password", "off"]);
    expect(screen.getByRole("link", { name: "Esri's site" }).getAttribute("href")).toBe(ESRI_ACCOUNT);
    const save = screen.getByRole<HTMLButtonElement>("button", { name: "Save" });
    expect(save.disabled).toBe(true);
    // The maps had found the last key refused (#443).
    act(() => useSatelliteRefusal.getState().refuse(useSatelliteRefusal.getState().generation));
    fireEvent.change(field, { target: { value: "my-key" } });
    fireEvent.click(save);
    expect((await screen.findByRole<HTMLButtonElement>("button", { name: "Checking…" })).disabled).toBe(true);
    expect(mocked.satelliteSetKey).toHaveBeenCalledWith("my-key");
    expect(useSatelliteRefusal.getState().refused).toBe(true);
    mocked.satelliteKeyKnown.mockResolvedValue(true);
    taken();
    const remove = await screen.findByRole("button", { name: "Remove key" });
    expect(useSatelliteRefusal.getState().refused).toBe(false);
    expect(document.body.innerHTML).not.toContain("my-key");

    mocked.satelliteSetKey.mockResolvedValueOnce(undefined);
    mocked.satelliteKeyKnown.mockResolvedValue(false);
    invalidated.mockClear();
    fireEvent.click(remove);
    expect((await screen.findByLabelText<HTMLInputElement>("Esri API key")).value).toBe("");
    expect(mocked.satelliteSetKey).toHaveBeenLastCalledWith(null);
    // Its tiles are gone from the cache's size too.
    expect(invalidated).toHaveBeenCalledWith({ queryKey: ["tileCacheInfo"] });
  });

  it("says why a key was not taken, and keeps it typed", async () => {
    mocked.satelliteKeyKnown.mockResolvedValue(false);
    mocked.satelliteSetKey.mockRejectedValue(commandError("satellite.refused", "x", { detail: "498, Token Invalid." }));
    show();
    const field = await screen.findByLabelText<HTMLInputElement>("Esri API key");
    fireEvent.change(field, { target: { value: "my-key" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Esri refused the key (498, Token Invalid.)");
    expect(field.value).toBe("my-key");
  });

  it("still offers to remove a key that could not be removed", async () => {
    mocked.satelliteKeyKnown.mockResolvedValue(true);
    mocked.satelliteSetKey.mockRejectedValue(commandError("satellite.notRemoved", "x", { detail: "busy" }));
    const invalidated = show();
    fireEvent.click(await screen.findByRole("button", { name: "Remove key" }));
    expect((await screen.findByRole("alert")).textContent).toBe("The key could not be removed: busy");
    expect(screen.getByRole("button", { name: "Remove key" })).toBeTruthy();
    expect(invalidated).toHaveBeenCalledWith({ queryKey: ["satelliteKey"] });
    expect(invalidated).toHaveBeenCalledWith({ queryKey: ["tileCacheInfo"] });
  });

  it("says when it cannot tell whether there is a key", async () => {
    mocked.satelliteKeyKnown.mockRejectedValue(commandError("tiles.clearFailed", "x", { detail: "busy" }));
    show();
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("busy"));
  });
});
