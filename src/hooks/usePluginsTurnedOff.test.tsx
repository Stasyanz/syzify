// @vitest-environment happy-dom
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { renderHook, waitFor, cleanup, act } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { api } from "../lib/tauri";
import { useToastStore } from "../stores/toastStore";
import { useLanguageStore } from "../lib/i18n";
import { usePluginsTurnedOff } from "./usePluginsTurnedOff";

vi.mock("../lib/tauri", () => ({ api: { takePluginsTurnedOff: vi.fn() } }));

function mount(vaultOpen: boolean) {
  const qc = new QueryClient();
  const invalidate = vi.spyOn(qc, "invalidateQueries");
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  const hook = renderHook(({ open }) => usePluginsTurnedOff(open), { wrapper, initialProps: { open: vaultOpen } });
  return { hook, invalidate };
}

const toasts = () => useToastStore.getState().toasts;

afterEach(cleanup);

beforeEach(() => {
  useToastStore.setState({ toasts: [] });
  useLanguageStore.setState({ language: "en" });
  vi.mocked(api.takePluginsTurnedOff).mockReset();
});

describe("usePluginsTurnedOff", () => {
  it("says, once the vault is open, each plugin an update turned off and what it holds", async () => {
    vi.mocked(api.takePluginsTurnedOff).mockResolvedValue([
      { id: "com.g", name: "Garmin Connect", permissions: ["read:timezone", "read:monitoring"] },
      { id: "com.w", name: "Weather", permissions: ["net:host=api.example.com"] },
    ]);
    const { hook, invalidate } = mount(false);
    expect(api.takePluginsTurnedOff).not.toHaveBeenCalled();

    hook.rerender({ open: true });
    await waitFor(() => expect(toasts()).toHaveLength(2));
    expect(toasts()[0]).toMatchObject({
      type: "warning",
      duration: 15_000,
      message:
        "“Garmin Connect” was turned off: this version of Syzify gives it more than you have confirmed. Enable it again in Settings → Plugins if you agree. It now has: Local date, time and time zone; Which days of all-day monitoring are stored, and whether each night is complete.",
    });
    expect(toasts()[1].message).toMatch(/It now has: Network: api\.example\.com\.$/);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["plugins"] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["pluginContributions"] });
  });

  it("says it in the user's language", async () => {
    useLanguageStore.setState({ language: "ru" });
    vi.mocked(api.takePluginsTurnedOff).mockResolvedValue([{ id: "com.g", name: "Garmin", permissions: ["read:timezone"] }]);
    mount(true);
    await waitFor(() => expect(toasts()).toHaveLength(1));
    expect(toasts()[0].message).toMatch(/^Плагин «Garmin» выключен: .* Теперь у него есть: Местн/);
  });

  it("says nothing when nothing was turned off, or the answer fails", async () => {
    vi.mocked(api.takePluginsTurnedOff).mockResolvedValueOnce([]);
    const { hook, invalidate } = mount(true);
    await waitFor(() => expect(api.takePluginsTurnedOff).toHaveBeenCalledTimes(1));
    vi.mocked(api.takePluginsTurnedOff).mockRejectedValueOnce("locked");
    // Locked and opened again: asked again.
    hook.rerender({ open: false });
    hook.rerender({ open: true });
    await waitFor(() => expect(api.takePluginsTurnedOff).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(toasts()).toEqual([]);
    expect(invalidate).not.toHaveBeenCalled();
  });

  it("says what came back even when the effect was torn down meanwhile", async () => {
    let answer: (v: { id: string; name: string; permissions: string[] }[]) => void = () => {};
    vi.mocked(api.takePluginsTurnedOff).mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const { hook } = mount(true);
    hook.unmount();
    await act(async () => answer([{ id: "com.g", name: "Garmin", permissions: ["read:monitoring"] }]));
    expect(toasts()).toHaveLength(1);
  });
});
