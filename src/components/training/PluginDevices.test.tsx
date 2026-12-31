// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api } from "../../lib/tauri";
import { useLanguageStore } from "../../lib/i18n";
import type { ChosenPluginDevice, FoundPluginDevice, PluginDeviceLive, PluginInfo } from "../../lib/types";
import { commandError } from "../../test/commandError";
import { PluginDevices, isDevicePlugin } from "./PluginDevices";

vi.mock("../../lib/tauri", () => ({
  api: {
    getPlugins: vi.fn(),
    trainingScanPluginDevices: vi.fn(),
    trainingAddPluginDevice: vi.fn(),
    trainingForgetPluginDevice: vi.fn(),
    trainingDeviceOnLaunch: vi.fn(),
    trainingChosenPluginDevices: vi.fn(),
  },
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

const found: FoundPluginDevice = { plugin_id: "com.remote", plugin_name: "Remote", address: "AA-BB", name: "Shifter R" };
const unnamed: FoundPluginDevice = { plugin_id: "com.other", plugin_name: "Other", address: "CC-DD", name: null };
/** `found` as the device chosen for its plugin: not connected ahead, unless said. */
const chosen = (over: Partial<ChosenPluginDevice> = {}): ChosenPluginDevice => ({ ...found, connect_on_launch: false, early: null, ...over });

function renderIt(devices: PluginDeviceLive[], ahead = false) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (d: PluginDeviceLive[], before: boolean) => (
    <QueryClientProvider client={qc}>
      <PluginDevices devices={d} ahead={before} />
    </QueryClientProvider>
  );
  const r = render(tree(devices, ahead));
  // The same answers kept (one client), as when the ride pairs after the block before it was shown.
  return { ...r, again: (d: PluginDeviceLive[], before = ahead) => r.rerender(tree(d, before)) };
}

beforeEach(() => {
  vi.clearAllMocks();
  act(() => useLanguageStore.getState().setPref("en"));
  mocked.getPlugins.mockResolvedValue([plugin()]);
  mocked.trainingScanPluginDevices.mockResolvedValue([found, unnamed]);
  mocked.trainingAddPluginDevice.mockResolvedValue(undefined);
  mocked.trainingForgetPluginDevice.mockResolvedValue(undefined);
  mocked.trainingDeviceOnLaunch.mockResolvedValue(undefined);
  mocked.trainingChosenPluginDevices.mockResolvedValue([]);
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
    expect(await screen.findByText("Shifter R")).toBeTruthy();
    const list = screen.getByRole("list", { name: "Devices found" });
    expect(list.textContent).toContain("Remote");
    expect(list.textContent).toContain("Unnamed device");
    fireEvent.click(screen.getAllByRole("button", { name: "Use" })[0]);
    await act(async () => {});
    expect(mocked.trainingAddPluginDevice).toHaveBeenCalledWith("com.remote", "AA-BB", "Shifter R");
    await waitFor(() => expect(screen.queryByRole("list", { name: "Devices found" })).toBeNull());
    again([device({ label: "paired" })]);
    expect(screen.getByText("Connected")).toBeTruthy();
    expect(screen.getByText("paired")).toBeTruthy();
    // A found device of a plugin that has one in the ride is not offered;
    // another plugin's still is.
    fireEvent.click(screen.getByRole("button", { name: "Find devices" }));
    expect(await screen.findByText("Unnamed device")).toBeTruthy();
    expect(screen.queryByText("Shifter R")).toBeNull();
    // None left to offer: said so.
    mocked.trainingScanPluginDevices.mockResolvedValue([found]);
    fireEvent.click(screen.getByRole("button", { name: "Find devices" }));
    expect(await screen.findByText("No device of your plugins nearby. Wake it up and search again.")).toBeTruthy();
    expect(screen.queryByRole("list", { name: "Devices found" })).toBeNull();
  });

  it("distinguishes identically named controllers in search and on the saved card", async () => {
    const one = { ...found, address: "00000000-1234-5678-9abc-00000000ab12", name: "Twin" };
    const two = { ...one, address: "10:23:45:67:cd:34" };
    mocked.trainingChosenPluginDevices.mockResolvedValue([chosen(one)]);
    mocked.trainingScanPluginDevices.mockResolvedValue([one, two]);
    const { container } = renderIt([], true);
    expect(await screen.findByText("…AB12")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Find devices" }));
    expect(await screen.findByText("…CD34")).toBeTruthy();
    expect(screen.getAllByText("Twin")).toHaveLength(2);
    expect(container.textContent).not.toContain(one.address);
    expect(container.textContent).not.toContain(two.address);
    fireEvent.click(screen.getByRole("button", { name: "Use" }));
    await waitFor(() => expect(mocked.trainingAddPluginDevice).toHaveBeenCalledWith("com.remote", two.address, "Twin"));
  });

  it("opts in only the chosen address, shows its early connection and can release it", async () => {
    mocked.trainingChosenPluginDevices.mockResolvedValue([chosen()]);
    renderIt([], true);
    const toggle = await screen.findByRole("switch", { name: "Connect when Syzify starts: Remote" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    // What the option costs is said with it: the device looked for, its plugin running, while the app is open.
    expect(screen.getByRole("note").getAttribute("aria-label")).toContain("keeps its plugin running for as long as Syzify is open");
    // The block stands in the devices' panel, which scrolls: its hint is laid over the panel, not counted in it.
    expect(screen.getByRole("note").classList.contains("hint-over")).toBe(true);
    expect(screen.queryByRole("button", { name: "Connect now" })).toBeNull();
    mocked.trainingChosenPluginDevices.mockResolvedValue([chosen({ connect_on_launch: true, early: device({ label: "Shift key", battery_pct: 81 }) })]);
    fireEvent.click(toggle);
    expect(await screen.findByText("Shift key")).toBeTruthy();
    expect(screen.getByText("Connected · 81%")).toBeTruthy();
    expect(mocked.trainingDeviceOnLaunch).toHaveBeenCalledWith("com.remote", "AA-BB", true);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    // Connected: nothing to ask for by hand.
    expect(screen.queryByRole("button", { name: "Connect now" })).toBeNull();
    await waitFor(() => expect((toggle as HTMLButtonElement).disabled).toBe(false));
    mocked.trainingChosenPluginDevices.mockResolvedValue([chosen()]);
    fireEvent.click(toggle);
    await screen.findByText("Joins when you connect the trainer");
    expect(mocked.trainingDeviceOnLaunch).toHaveBeenLastCalledWith("com.remote", "AA-BB", false);
    expect(mocked.trainingForgetPluginDevice).not.toHaveBeenCalled();
  });

  it("offers to reconnect after leaving a ride and reports startup errors", async () => {
    mocked.trainingChosenPluginDevices.mockResolvedValue([chosen({ connect_on_launch: true })]);
    mocked.trainingDeviceOnLaunch.mockRejectedValueOnce(commandError("training.failed", "not available"));
    renderIt([], true);
    fireEvent.click(await screen.findByRole("button", { name: "Connect now" }));
    expect((await screen.findByRole("alert")).textContent).toBe("not available");
    expect(mocked.trainingDeviceOnLaunch).toHaveBeenCalledWith("com.remote", "AA-BB", true);
  });

  it("shows a device connected ahead as it is: looked for, with its plugin's error, failed", async () => {
    const card = () => document.querySelector("[data-status='chosen']")!;
    // Looked for: no battery to show yet, and nothing of the plugin's.
    mocked.trainingChosenPluginDevices.mockResolvedValue([chosen({ connect_on_launch: true, early: device({ status: "searching", label: "stale" }) })]);
    const first = renderIt([], true);
    expect(await screen.findByText("Searching…")).toBeTruthy();
    expect(card().textContent).not.toContain("%");
    expect(screen.queryByText("stale")).toBeNull();
    expect(screen.queryByText("Joins when you connect the trainer")).toBeNull();
    expect(screen.queryByRole("button", { name: "Connect now" })).toBeNull();
    first.unmount();
    // Its plugin's own error, in the plugin's words.
    mocked.trainingChosenPluginDevices.mockResolvedValue([chosen({ connect_on_launch: true, early: device({ label: "Wrong firmware", plugin_error: true }) })]);
    const second = renderIt([], true);
    expect((await screen.findByText("Wrong firmware")).className).toContain("text-danger");
    expect(screen.getByText("Connected").className).toContain("text-muted");
    second.unmount();
    // A link that failed: said as a failure, and asked for again by hand.
    mocked.trainingChosenPluginDevices.mockResolvedValue([chosen({ connect_on_launch: true, early: device({ status: "failed", problem: "bluetooth_unavailable" }) })]);
    renderIt([], true);
    const failed = await screen.findByText(/Bluetooth is unavailable/);
    expect(failed.className).toContain("text-danger");
    fireEvent.click(screen.getByRole("button", { name: "Connect now" }));
    await waitFor(() => expect(mocked.trainingDeviceOnLaunch).toHaveBeenCalledWith("com.remote", "AA-BB", true));
  });

  it("reads a device connected ahead again while it lives, and no more once it is over or not connected", async () => {
    mocked.trainingChosenPluginDevices.mockResolvedValue([chosen({ connect_on_launch: true, early: device({ status: "searching" }) })]);
    renderIt([], true);
    expect(await screen.findByText("Searching…")).toBeTruthy();
    // Nothing is clicked: the device is found, and the next reading shows that.
    mocked.trainingChosenPluginDevices.mockResolvedValue([chosen({ connect_on_launch: true, early: device({ battery_pct: 60 }) })]);
    expect(await screen.findByText("Connected · 60%", undefined, { timeout: 3000 })).toBeTruthy();
    // Its link failed: said, and that was the last reading. Opted in alone is nothing to keep reading for.
    mocked.trainingChosenPluginDevices.mockResolvedValue([chosen({ connect_on_launch: true, early: device({ status: "failed", problem: "link_gone" }) })]);
    expect(await screen.findByText(/the link is gone/, undefined, { timeout: 3000 })).toBeTruthy();
    const read = mocked.trainingChosenPluginDevices.mock.calls.length;
    await act(async () => new Promise((done) => setTimeout(done, 1300)));
    expect(mocked.trainingChosenPluginDevices.mock.calls.length).toBe(read);
  });

  it("takes no second press of the switch or of Connect now while the first is carried out", async () => {
    mocked.trainingChosenPluginDevices.mockResolvedValue([chosen({ connect_on_launch: true })]);
    let answer: () => void = () => {};
    mocked.trainingDeviceOnLaunch.mockReturnValue(new Promise<void>((resolve) => (answer = resolve)));
    renderIt([], true);
    const now = await screen.findByRole("button", { name: "Connect now" });
    const toggle = screen.getByRole("switch", { name: "Connect when Syzify starts: Remote" });
    fireEvent.click(now);
    await waitFor(() => expect((toggle as HTMLButtonElement).disabled).toBe(true));
    expect((now as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(now);
    fireEvent.click(toggle);
    expect(mocked.trainingDeviceOnLaunch).toHaveBeenCalledTimes(1);
    await act(async () => answer());
    await waitFor(() => expect((toggle as HTMLButtonElement).disabled).toBe(false));
  });

  it("says that the device is another plugin's", async () => {
    mocked.trainingChosenPluginDevices.mockResolvedValue([chosen()]);
    mocked.trainingDeviceOnLaunch.mockRejectedValueOnce(commandError("training.deviceTaken", "Another plugin is connected to this device"));
    renderIt([], true);
    fireEvent.click(await screen.findByRole("switch", { name: "Connect when Syzify starts: Remote" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Another plugin is connected to this device");
  });

  it("in a ride never asks what was chosen ahead", async () => {
    renderIt([]);
    await screen.findByRole("button", { name: "Find devices" });
    expect(mocked.trainingChosenPluginDevices).not.toHaveBeenCalled();
  });

  it("before a ride chooses a device, shows it waiting, offers another and forgets it", async () => {
    renderIt([], true);
    fireEvent.click(await screen.findByRole("button", { name: "Find devices" }));
    expect(await screen.findByText("Shifter R")).toBeTruthy();
    expect(screen.queryByText("Joins when you connect the trainer")).toBeNull();
    // Chosen: asked for again, and its card says it waits for the ride.
    mocked.trainingChosenPluginDevices.mockResolvedValue([chosen()]);
    fireEvent.click(screen.getAllByRole("button", { name: "Use" })[0]);
    expect(await screen.findByText("Joins when you connect the trainer")).toBeTruthy();
    expect(mocked.trainingAddPluginDevice).toHaveBeenCalledWith("com.remote", "AA-BB", "Shifter R");
    expect(screen.queryByRole("list", { name: "Devices found" })).toBeNull();
    // The card says which device: its plugin, and the name it was found by.
    const card = () => document.querySelector("[data-status='chosen']")!;
    expect(card().textContent).toContain("Remote");
    expect(screen.getByTestId("chosen-name").textContent).toBe("Shifter R");
    // The chosen device is not offered again; another of the same plugin is.
    const other: FoundPluginDevice = { ...found, address: "EE-FF", name: "Shifter L" };
    mocked.trainingScanPluginDevices.mockResolvedValue([found, other]);
    fireEvent.click(screen.getByRole("button", { name: "Find devices" }));
    expect(await screen.findByText("Shifter L")).toBeTruthy();
    expect(screen.getByRole("list", { name: "Devices found" }).textContent).not.toContain("Shifter R");
    // Seen by that search, the chosen one's card says it is near.
    expect(screen.getByText("Nearby: joins when you connect the trainer")).toBeTruthy();
    // A search that sees it alone has found what it looked for: not "no device nearby".
    mocked.trainingScanPluginDevices.mockResolvedValue([found]);
    fireEvent.click(screen.getByRole("button", { name: "Find devices" }));
    await waitFor(() => expect(screen.queryByText("Shifter L")).toBeNull());
    expect(screen.getByText("Nearby: joins when you connect the trainer")).toBeTruthy();
    expect(screen.queryByText("No device of your plugins nearby. Wake it up and search again.")).toBeNull();
    // Asleep at the next search: the card says only that it waits, and the search that nothing is near.
    mocked.trainingScanPluginDevices.mockResolvedValue([]);
    fireEvent.click(screen.getByRole("button", { name: "Find devices" }));
    expect(await screen.findByText("No device of your plugins nearby. Wake it up and search again.")).toBeTruthy();
    expect(screen.getByText("Joins when you connect the trainer")).toBeTruthy();
    // Another of the plugin's devices chosen in its place: the card names that one.
    mocked.trainingScanPluginDevices.mockResolvedValue([other]);
    fireEvent.click(screen.getByRole("button", { name: "Find devices" }));
    expect(await screen.findByText("Shifter L")).toBeTruthy();
    mocked.trainingChosenPluginDevices.mockResolvedValue([chosen({ address: "EE-FF", name: "Shifter L" })]);
    fireEvent.click(screen.getByRole("button", { name: "Use" }));
    await waitFor(() => expect(screen.getByTestId("chosen-name").textContent).toBe("Shifter L"));
    expect(mocked.trainingAddPluginDevice).toHaveBeenLastCalledWith("com.remote", "EE-FF", "Shifter L");
    expect(document.querySelectorAll("[data-status='chosen']")).toHaveLength(1);
    // Forgotten: asked for again, the card gone.
    mocked.trainingChosenPluginDevices.mockResolvedValue([]);
    fireEvent.click(screen.getByRole("button", { name: "Forget: Remote" }));
    await waitFor(() => expect(screen.queryByText("Joins when you connect the trainer")).toBeNull());
    expect(mocked.trainingForgetPluginDevice).toHaveBeenCalledWith("com.remote");
  });

  it("in a ride shows no card of what was chosen ahead, though the block before the ride has asked for it", async () => {
    mocked.trainingChosenPluginDevices.mockResolvedValue([chosen()]);
    const { again, container } = renderIt([], true);
    expect(await screen.findByText("Joins when you connect the trainer")).toBeTruthy();
    // The ride has paired and the device is in it: its card is the ride's, and the only one.
    again([device()], false);
    expect(screen.queryByText("Joins when you connect the trainer")).toBeNull();
    expect(container.querySelectorAll("[data-status]")).toHaveLength(1);
    expect(container.querySelector("[data-status='chosen']")).toBeNull();
    // And a search in the ride offers nothing to the plugin whose device is alive, chosen or not.
    fireEvent.click(screen.getByRole("button", { name: "Find devices" }));
    expect(await screen.findByText("Unnamed device")).toBeTruthy();
    expect(screen.queryByText("Shifter R")).toBeNull();
  });

  it("before a ride says a chosen device is nearby only when the search saw that very device", async () => {
    mocked.trainingChosenPluginDevices.mockResolvedValue([chosen()]);
    // The chosen one is asleep; another of the same plugin, and one of another plugin at the same address, are seen.
    const left: FoundPluginDevice = { ...found, address: "EE-FF", name: "Shifter L" };
    const namesake: FoundPluginDevice = { ...unnamed, address: "AA-BB", name: "Namesake" };
    mocked.trainingScanPluginDevices.mockResolvedValue([left, namesake]);
    renderIt([], true);
    expect(await screen.findByText("Joins when you connect the trainer")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Find devices" }));
    expect(await screen.findByText("Shifter L")).toBeTruthy();
    // Both are offered, and the card does not say the chosen one is near.
    expect(screen.getByText("Namesake")).toBeTruthy();
    expect(screen.getByText("Joins when you connect the trainer")).toBeTruthy();
    expect(screen.queryByText("Nearby: joins when you connect the trainer")).toBeNull();
  });

  it("names each Forget by its plugin, and says before a ride that what is chosen could not be read", async () => {
    mocked.trainingChosenPluginDevices.mockResolvedValue([
      chosen(),
      chosen(unnamed),
    ]);
    const first = renderIt([], true);
    expect(await screen.findByRole("button", { name: "Forget: Other" })).toBeTruthy();
    // One found without a name is chosen without one: its card names the plugin alone.
    expect(screen.getAllByTestId("chosen-name").map((n) => n.textContent)).toEqual(["Shifter R"]);
    expect(screen.getByRole("button", { name: "Forget: Remote" }).textContent).toBe("Forget");
    expect(screen.queryByRole("alert")).toBeNull();
    first.unmount();
    // Not read: said, for an empty block would say nothing is chosen.
    mocked.trainingChosenPluginDevices.mockRejectedValue(commandError("training.failed", "the vault is busy"));
    const { again } = renderIt([], true);
    expect((await screen.findByRole("alert")).textContent).toBe("the vault is busy");
    // A search's own error is said before it.
    mocked.trainingScanPluginDevices.mockRejectedValue(commandError("training.failed", "no adapter"));
    fireEvent.click(screen.getByRole("button", { name: "Find devices" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("no adapter"));
    // In the ride it is not the block's to say.
    mocked.trainingScanPluginDevices.mockResolvedValue([]);
    fireEvent.click(screen.getByRole("button", { name: "Find devices" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("the vault is busy"));
    again([device()], false);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("before a ride shows a chosen device even with its plugin's list not yet read", async () => {
    mocked.getPlugins.mockResolvedValue([]);
    mocked.trainingChosenPluginDevices.mockResolvedValue([chosen()]);
    renderIt([], true);
    expect(await screen.findByText("Joins when you connect the trainer")).toBeTruthy();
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
    fireEvent.click(screen.getByRole("button", { name: "Forget: Remote" }));
    await act(async () => {});
    expect(mocked.trainingForgetPluginDevice).toHaveBeenCalledWith("com.remote");
  });

  it("offers another device to a plugin whose device is over", async () => {
    renderIt([device({ status: "stopped", problem: "stopped_responding" })]);
    fireEvent.click(screen.getByRole("button", { name: "Find devices" }));
    expect(await screen.findByText("Shifter R")).toBeTruthy();
  });

  it("says the last error, not an older one", async () => {
    mocked.trainingScanPluginDevices.mockRejectedValue(commandError("training.unsupported", "Indoor training needs macOS or Linux"));
    mocked.trainingForgetPluginDevice.mockRejectedValue(commandError("training.noSession", "No training session"));
    renderIt([device()]);
    fireEvent.click(screen.getByRole("button", { name: "Find devices" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Indoor training needs macOS or Linux");
    fireEvent.click(screen.getByRole("button", { name: "Forget: Remote" }));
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
