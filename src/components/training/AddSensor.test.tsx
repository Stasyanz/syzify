// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api } from "../../lib/tauri";
import { useLanguageStore } from "../../lib/i18n";
import type { Found, FoundDevice, LinkStatus, TrainingLive } from "../../lib/types";
import { commandError } from "../../test/commandError";
import { AddSensor, joinable, removable } from "./AddSensor";

vi.mock("../../lib/tauri", () => ({ api: { trainingScan: vi.fn(), trainingAddSensor: vi.fn() } }));
const mocked = vi.mocked(api);

function link(role: LinkStatus["role"]): LinkStatus {
  return { role, state: "connected", name: null, problem: null, detail: null };
}

/** A session of these roles, in this phase; only what the panel reads. */
function session(phase: TrainingLive["phase"], roles: LinkStatus["role"][] = ["trainer"]): TrainingLive {
  return { phase, links: roles.map(link) } as TrainingLive;
}

function found(over: Partial<FoundDevice>): FoundDevice {
  return { role: "strap", radio: "ble", address: "HR-1", name: "HRM-Pro", other_side: null, lone_side: false, ...over };
}

const strap = found({});
const pair = found({ role: "pedals", address: "L-1", name: "ASSIOMA L", other_side: "R-1" });
const lone = found({ role: "pedals", radio: "ant", address: "ant:11:7", name: null, lone_side: true });
const trainer = found({ role: "trainer", address: "TR-1", name: "AVANTI" });

function scanned(devices: FoundDevice[], over: Partial<Found> = {}) {
  mocked.trainingScan.mockResolvedValue({ devices, stick: null, stick_in_session: false, ...over });
}

function renderIt(live: TrainingLive) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (l: TrainingLive) => (
    <QueryClientProvider client={qc}>
      <AddSensor live={l} />
    </QueryClientProvider>
  );
  const r = render(tree(live));
  return { ...r, again: (l: TrainingLive) => r.rerender(tree(l)) };
}

const search = () => fireEvent.click(screen.getByRole("button", { name: /^Search/ }));

beforeEach(() => {
  vi.clearAllMocks();
  act(() => useLanguageStore.getState().setPref("en"));
  scanned([trainer, pair, lone, strap]);
  mocked.trainingAddSensor.mockResolvedValue(undefined);
});
afterEach(cleanup);

describe("joinable", () => {
  it("is a strap at any time and pedals before the ride, never what the session has", () => {
    expect(joinable(session("pairing"))).toEqual(["pedals", "strap"]);
    expect(joinable(session("pairing", ["trainer", "pedals"]))).toEqual(["strap"]);
    expect(joinable(session("pairing", ["trainer", "strap"]))).toEqual(["pedals"]);
    expect(joinable(session("riding"))).toEqual(["strap"]);
    expect(joinable(session("paused"))).toEqual(["strap"]);
    expect(joinable(session("riding", ["trainer", "strap"]))).toEqual([]);
    expect(joinable(session("finishing"))).toEqual([]);
  });
});

describe("removable", () => {
  it("is the strap at any time and the pedals before the ride, never the trainer", () => {
    expect(removable(session("riding"), "strap")).toBe(true);
    expect(removable(session("pairing"), "strap")).toBe(true);
    expect(removable(session("finishing"), "strap")).toBe(false);
    expect(removable(session("pairing"), "pedals")).toBe(true);
    expect(removable(session("riding"), "pedals")).toBe(false);
    expect(removable(session("pairing"), "trainer")).toBe(false);
  });
});

describe("AddSensor", () => {
  it("is not there once nothing may join", () => {
    const { container } = renderIt(session("riding", ["trainer", "pedals", "strap"]));
    expect(container.innerHTML).toBe("");
  });

  it("before the ride, adds a pair of pedals as its two, and the strap alone", async () => {
    renderIt(session("pairing"));
    expect(screen.getByText(/heart rate strap or power pedals on later/)).toBeTruthy();
    expect(screen.queryByText(/No strap or pedals found/)).toBeNull();
    search();
    expect(await screen.findByText("ASSIOMA L")).toBeTruthy();
    expect(screen.queryByText("AVANTI")).toBeNull();
    expect(screen.getByText(/both pedals/)).toBeTruthy();
    expect(screen.getByText("Unnamed device")).toBeTruthy();
    expect(screen.getByText(/one pedal of a pair/)).toBeTruthy();
    expect(screen.getByText("ANT+ stick")).toBeTruthy();
    const adds = screen.getAllByText("Add");
    expect(adds).toHaveLength(3);
    fireEvent.click(adds[0]);
    await waitFor(() => expect(mocked.trainingAddSensor).toHaveBeenCalledWith("pedals", ["L-1", "R-1"]));
    // Added: the pedals found are no more to add, either of them, before the session says it has them. The
    // strap found in the same search still is.
    await waitFor(() => expect(screen.queryByText("ASSIOMA L")).toBeNull());
    expect(screen.queryByText("Unnamed device")).toBeNull();
    expect(screen.getByText("HRM-Pro")).toBeTruthy();
    expect(screen.getByText("Search again")).toBeTruthy();
    expect(mocked.trainingScan).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText("Add"));
    await waitFor(() => expect(mocked.trainingAddSensor).toHaveBeenLastCalledWith("strap", ["HR-1"]));
    // Both added: the list has served, and is not said to have found nothing.
    await waitFor(() => expect(screen.queryByText("HRM-Pro")).toBeNull());
    expect(screen.queryByText(/No strap or pedals found/)).toBeNull();
    // The pedals added before it are not back.
    expect(screen.queryByText("ASSIOMA L")).toBeNull();
    expect(screen.queryAllByText("Add")).toHaveLength(0);
  });

  it("once a device has joined on the stick, offers the rest found over Bluetooth only (#506)", async () => {
    const antStrap = found({ radio: "ant", address: "ant:120:5", name: "HRM-Dual" });
    scanned([lone, antStrap, strap]);
    renderIt(session("pairing"));
    search();
    fireEvent.click((await screen.findAllByText("Add"))[0]);
    await waitFor(() => expect(mocked.trainingAddSensor).toHaveBeenCalledWith("pedals", ["ant:11:7"]));
    await waitFor(() => expect(screen.queryByText("HRM-Dual")).toBeNull());
    expect(screen.getByText("HRM-Pro")).toBeTruthy();
    expect(screen.getByText(/in use by this session: only Bluetooth/)).toBeTruthy();
  });

  it("offers what was found again after a new search, and a role freed since (#430)", async () => {
    const { again } = renderIt(session("pairing"));
    search();
    fireEvent.click((await screen.findAllByText("Add"))[2]);
    await waitFor(() => expect(screen.queryByText("HRM-Pro")).toBeNull());
    // The strap joined over Bluetooth: the pedal found on the stick is still to be added, and the stick is not
    // said to be the session's.
    expect(screen.getByText("Unnamed device")).toBeTruthy();
    expect(screen.queryByText(/in use by this session/)).toBeNull();
    // The strap joined and was removed since: this list does not offer it, a new search does.
    again(session("pairing"));
    expect(screen.queryByText("HRM-Pro")).toBeNull();
    search();
    expect(await screen.findByText("HRM-Pro")).toBeTruthy();
    expect(screen.getAllByText("Add")).toHaveLength(3);
  });

  it("says what may join, by what is missing", () => {
    const { again } = renderIt(session("pairing", ["trainer", "pedals"]));
    expect(screen.getByText(/heart rate strap on later/)).toBeTruthy();
    again(session("pairing", ["trainer", "strap"]));
    expect(screen.getByText(/power pedals on later/)).toBeTruthy();
    again(session("riding", ["trainer", "pedals"]));
    expect(screen.getByText(/during the ride too/)).toBeTruthy();
    expect(screen.queryByText("Power pedals are added before the ride starts.")).toBeNull();
  });

  it("in a ride offers the strap only, and says the pedals wait", async () => {
    const { again } = renderIt(session("pairing"));
    search();
    expect(await screen.findByText("ASSIOMA L")).toBeTruthy();
    again(session("riding"));
    expect(screen.queryByText("ASSIOMA L")).toBeNull();
    expect(screen.getByText("HRM-Pro")).toBeTruthy();
    expect(screen.getByText("Power pedals are added before the ride starts.")).toBeTruthy();
    expect(screen.getByText("Search again")).toBeTruthy();
  });

  it("says when nothing was found, and why the stick did not search", async () => {
    scanned([trainer], { stick_in_session: true });
    const { unmount } = renderIt(session("riding"));
    search();
    expect(await screen.findByText(/No strap or pedals found/)).toBeTruthy();
    expect(screen.getByText(/in use by this session: only Bluetooth/)).toBeTruthy();
    unmount();
    scanned([strap], { stick: { kind: "in_use" } });
    const second = renderIt(session("riding"));
    search();
    expect(await screen.findByText(/another app is using it/)).toBeTruthy();
    second.unmount();
    scanned([strap], { stick: { kind: "no_access" } });
    const third = renderIt(session("riding"));
    search();
    expect(await screen.findByText(/Syzify may not use it\. Install the udev rule/)).toBeTruthy();
    third.unmount();
    scanned([strap], { stick: { kind: "other", detail: "no answer" } });
    renderIt(session("riding"));
    search();
    expect(await screen.findByText(/did not search: no answer/)).toBeTruthy();
    expect(screen.queryByText(/No strap or pedals found/)).toBeNull();
  });

  it("says why a device was refused, and a new search clears it", async () => {
    mocked.trainingAddSensor.mockRejectedValue(commandError("training.stickHeld", "The stick is held"));
    renderIt(session("riding"));
    search();
    fireEvent.click(await screen.findByText("Add"));
    expect((await screen.findByRole("alert")).textContent).toMatch(/ANT\+ stick is in use by this session/);
    expect(screen.getByText("HRM-Pro")).toBeTruthy();
    let answer: (f: Found) => void = () => {};
    mocked.trainingScan.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    search();
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(screen.getByText("Searching…")).toBeTruthy();
    await act(async () => answer({ devices: [], stick: null, stick_in_session: false }));
    expect(await screen.findByText(/No strap or pedals found/)).toBeTruthy();
    mocked.trainingScan.mockRejectedValue(commandError("training.bluetoothOff", "Bluetooth is off"));
    search();
    expect((await screen.findByRole("alert")).textContent).toBeTruthy();
  });
});
