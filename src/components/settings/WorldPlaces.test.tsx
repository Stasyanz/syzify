// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useLanguageStore } from "../../lib/i18n";

vi.mock("../../lib/tauri", () => ({ api: { getSetting: vi.fn(), setSetting: vi.fn() } }));

import { api } from "../../lib/tauri";
import { WORLD_PLACES_SETTING, WorldPlaces } from "./WorldPlaces";

const mocked = vi.mocked(api);
function show() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <WorldPlaces />
    </QueryClientProvider>,
  );
}
const toggle = () => screen.getByRole("switch", { name: "Real places in the 3D world" });

beforeEach(() => {
  vi.clearAllMocks();
  act(() => useLanguageStore.getState().setPref("en"));
  mocked.setSetting.mockResolvedValue(undefined);
});
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});

it("is off until the user turns it on, and says which server learns where the course is (#436)", async () => {
  let stored: string | null = null;
  mocked.getSetting.mockImplementation(async () => stored);
  mocked.setSetting.mockImplementation(async (_key, value) => {
    stored = value;
  });
  show();
  await waitFor(() => expect(mocked.getSetting).toHaveBeenCalledWith(WORLD_PLACES_SETTING));
  expect(WORLD_PLACES_SETTING).toBe("world.places_enabled");
  expect(toggle().getAttribute("aria-checked")).toBe("false");
  expect(screen.getByText(/tiles\.openfreemap\.org \(OpenStreetMap data\), which tells that server where the course is/)).toBeTruthy();

  fireEvent.click(toggle());
  await waitFor(() => expect(mocked.setSetting).toHaveBeenCalledWith(WORLD_PLACES_SETTING, "true"));
  await waitFor(() => expect(toggle().getAttribute("aria-checked")).toBe("true"));
  fireEvent.click(toggle());
  await waitFor(() => expect(mocked.setSetting).toHaveBeenLastCalledWith(WORLD_PLACES_SETTING, "false"));
  await waitFor(() => expect(toggle().getAttribute("aria-checked")).toBe("false"));
});

it("counts only a plain yes as on", async () => {
  mocked.getSetting.mockResolvedValue("1");
  show();
  await waitFor(() => expect(mocked.getSetting).toHaveBeenCalled());
  expect(toggle().getAttribute("aria-checked")).toBe("false");
});

it("says so when the answer could not be read or kept", async () => {
  mocked.getSetting.mockRejectedValue("the vault is locked");
  show();
  expect((await screen.findByRole("alert")).textContent).toBe("the vault is locked");
  cleanup();
  mocked.getSetting.mockResolvedValue(null);
  mocked.setSetting.mockRejectedValue("disk full");
  show();
  await waitFor(() => expect(mocked.getSetting).toHaveBeenCalledTimes(2));
  fireEvent.click(toggle());
  expect((await screen.findByRole("alert")).textContent).toBe("disk full");
  expect(toggle().getAttribute("aria-checked")).toBe("false");
});

it("is not shown in a release build, nor asks anything there: the world itself is not there yet", () => {
  vi.stubEnv("DEV", false);
  mocked.getSetting.mockResolvedValue("true");
  show();
  expect(screen.queryByRole("switch")).toBeNull();
  expect(mocked.getSetting).not.toHaveBeenCalled();
});
