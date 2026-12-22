// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api } from "../../lib/tauri";
import { useLanguageStore } from "../../lib/i18n";
import type { FoundPluginDevice, PluginDeviceLive, PluginInfo } from "../../lib/types";
import { commandError } from "../../test/commandError";
import { PluginDevices, isDevicePlugin } from "./PluginDevices";

vi.mock("../../lib/tauri", () => ({
  api: { getPlugins: vi.fn(), trainingScanPluginDevices: vi.fn(), trainingAddPluginDevice: vi.fn(), trainingForgetPluginDevice: vi.fn() },
}));
const mocked = vi.mocked(api);

function plugin(over: Partial<PluginInfo> = {}): PluginInfo {
  return {
    id: "com.remote",
    name: "Remote",
    version: "1.0.0",
    author: null,
    description: null,
    enabled: true,
    contributes: [],
    permissions: ["ble:service=fe00", "ride:input"],
    network_hosts: [],
    signed: true,
    key_fingerprint: null,
    source: "plugins/com.remote",
    installed_at: "",
    new_permissions: [],
    ...over,
  } as PluginInfo;
}

function device(over: Partial<PluginDeviceLive> = {}): PluginDeviceLive {
  return {
    plugin_id: "com.remote",
    plugin_name: "Remote",
    status: "ready",
    problem: null,
    label: null,
    plugin_error: false,
    battery_pct: null,
    not_shifting: false,
    ...over,
  };
}

const found: FoundPluginDevice = { plugin_id: "com.remote", plugin_name: "Remote", address: "AA-BB", name: "Click R" };
const unnamed: FoundPluginDevice = { plugin_id: "com.other", plugin_name: "Other", address: "CC-DD", name: null };

function renderIt(devices: PluginDeviceLive[]) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (d: PluginDeviceLive[]) => (
    <QueryClientProvider client={qc}>
      <PluginDevices devices={d} />
    </QueryClientProvider>
  );
  const r = render(tree(devices));
  return { ...r, again: (d: PluginDeviceLive[]) => r.rerender(tree(d)) };
}

beforeEach(() => {
  vi.clearAllMocks();
  act(() => useLanguageStore.getState().setPref("en"));
  mocked.getPlugins.mockResolvedValue([plugin()]);
  mocked.trainingScanPluginDevices.mockResolvedValue([found, unnamed]);
  mocked.trainingAddPluginDevice.mockResolvedValue(undefined);
  mocked.trainingForgetPluginDevice.mockResolvedValue(undefined);
});
afterEach(cleanup);

describe("isDevicePlugin", () => {
  it("is an enabled plugin with a Bluetooth service", () => {
    expect(isDevicePlugin(plugin())).toBe(true);
    expect(isDevicePlugin(plugin({ permissions: [" ble:service=fe00 "] }))).toBe(true);
    expect(isDevicePlugin(plugin({ enabled: false }))).toBe(false);
    expect(isDevicePlugin(plugin({ permissions: ["net:host=a.example.com", "ride:input"] }))).toBe(false);
  });
});

describe("PluginDevices", () => {
  it("is not there without a device plugin or a device", async () => {
    mocked.getPlugins.mockResolvedValue([plugin({ enabled: false }), plugin({ id: "com.sync", permissions: ["net:host=a.example.com"] })]);
    const { container } = renderIt([]);
    await act(async () => {});
    expect(container.textContent).toBe("");
  });

  it("finds a device, uses it, and the card takes over", async () => {
    const { again } = renderIt([]);
    const search = await screen.findByRole("button", { name: "Find devices" });
    fireEvent.click(search);
    expect(await screen.findByText("Click R")).toBeTruthy();
    const list = screen.getByRole("list", { name: "Devices found" });
    expect(list.textContent).toContain("Remote");
    expect(list.textContent).toContain("Unnamed device");
    fireEvent.click(screen.getAllByRole("button", { name: "Use" })[0]);
    await act(async () => {});
    expect(mocked.trainingAddPluginDevice).toHaveBeenCalledWith("com.remote", "AA-BB");
    await waitFor(() => expect(screen.queryByRole("list", { name: "Devices found" })).toBeNull());
    again([device({ label: "paired" })]);
    expect(screen.getByText("Connected")).toBeTruthy();
    expect(screen.getByText("paired")).toBeTruthy();
    // A found device of a plugin that has one in the ride is not offered;
    // another plugin's still is.
    fireEvent.click(screen.getByRole("button", { name: "Find devices" }));
    expect(await screen.findByText("Unnamed device")).toBeTruthy();
    expect(screen.queryByText("Click R")).toBeNull();
    // None left to offer: said so.
    mocked.trainingScanPluginDevices.mockResolvedValue([found]);
    fireEvent.click(screen.getByRole("button", { name: "Find devices" }));
    expect(await screen.findByText("No device of your plugins nearby. Wake it up and search again.")).toBeTruthy();
    expect(screen.queryByRole("list", { name: "Devices found" })).toBeNull();
  });

  it("says when nothing is nearby, and shows a search under way", async () => {
    let answer: (found: FoundPluginDevice[]) => void = () => {};
    mocked.trainingScanPluginDevices.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    renderIt([]);
    fireEvent.click(await screen.findByRole("button", { name: "Find devices" }));
    const searching = await screen.findByRole("button", { name: "Searching…" });
    expect((searching as HTMLButtonElement).disabled).toBe(true);
    await act(async () => answer([]));
    expect(await screen.findByText("No device of your plugins nearby. Wake it up and search again.")).toBeTruthy();
  });

  it("shows each state of a device, its battery and its word, and forgets it", async () => {
    mocked.getPlugins.mockResolvedValue([]);
    const { again } = renderIt([device({ status: "searching" })]);
    expect(screen.getByText("Searching…").className).toContain("text-muted");
    again([device({ status: "connecting" })]);
    expect(screen.getByText("Connecting…")).toBeTruthy();
    again([device({ status: "refused" })]);
    expect(screen.getByText("A trainer or sensor: never a plugin's device").className).toContain("text-danger");
    again([device({ status: "failed", problem: "bluetooth_unavailable" })]);
    expect(screen.getByText("Failed: Bluetooth is unavailable").className).toContain("text-danger");
    again([device({ status: "failed" })]);
    expect(screen.getByText("Failed: something went wrong")).toBeTruthy();
    again([device({ status: "stopped", problem: "stopped_responding" })]);
    expect(screen.getByText("The plugin stopped: it stopped responding").className).toContain("text-danger");
    again([device({ status: "stopped" })]);
    expect(screen.getByText("The plugin stopped")).toBeTruthy();
    // Each reason, worded by the app.
    const reasons = {
      not_loaded: "it could not be loaded",
      malformed: "it kept answering what the app cannot read",
      subscribe_failing: "the device keeps refusing it",
      link_gone: "the link is gone",
      other: "something went wrong",
    } as const;
    for (const [problem, words] of Object.entries(reasons)) {
      again([device({ status: "stopped", problem: problem as keyof typeof reasons })]);
      expect(screen.getByText(`The plugin stopped: ${words}`)).toBeTruthy();
    }
    again([device({ battery_pct: 64, label: "handshake refused", plugin_error: true, not_shifting: true })]);
    expect(screen.getByText("Battery 64%").className).toContain("sr-only");
    expect(screen.getByText("handshake refused").className).toContain("text-danger");
    expect(screen.getByText("Turn the virtual gears on to shift with it")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Forget" }));
    await act(async () => {});
    expect(mocked.trainingForgetPluginDevice).toHaveBeenCalledWith("com.remote");
  });

  it("offers another device to a plugin whose device is over", async () => {
    renderIt([device({ status: "stopped", problem: "stopped_responding" })]);
    fireEvent.click(screen.getByRole("button", { name: "Find devices" }));
    expect(await screen.findByText("Click R")).toBeTruthy();
  });

  it("says the last error, not an older one", async () => {
    mocked.trainingScanPluginDevices.mockRejectedValue(commandError("training.unsupported", "Indoor training needs macOS or Linux"));
    mocked.trainingForgetPluginDevice.mockRejectedValue(commandError("training.noSession", "No training session"));
    renderIt([device()]);
    fireEvent.click(screen.getByRole("button", { name: "Find devices" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Indoor training needs macOS or Linux");
    fireEvent.click(screen.getByRole("button", { name: "Forget" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("No training session"));
    // And a scan again clears the forget's.
    mocked.trainingScanPluginDevices.mockResolvedValue([]);
    fireEvent.click(screen.getByRole("button", { name: "Find devices" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  it("says a refusal", async () => {
    mocked.trainingScanPluginDevices.mockRejectedValue(commandError("training.unsupported", "Indoor training needs macOS or Linux"));
    renderIt([]);
    fireEvent.click(await screen.findByRole("button", { name: "Find devices" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Indoor training needs macOS or Linux");
  });
});
