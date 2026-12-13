// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import { readStoredSatellite, useRideViewStore } from "./rideViewStore";

const view = () => useRideViewStore.getState();

beforeEach(() => {
  localStorage.clear();
  useRideViewStore.setState({ satellite: false, satelliteRefusal: null });
});

describe("the satellite in the ride's view (#418)", () => {
  it("is the map until chosen, and the choice is kept", () => {
    expect(readStoredSatellite()).toBe(false);
    view().setSatellite(true);
    expect([view().satellite, readStoredSatellite()]).toEqual([true, true]);
    view().setSatellite(false);
    expect([view().satellite, readStoredSatellite()]).toEqual([false, false]);
  });

  it("goes back to the map when the key is refused, said once", () => {
    view().setSatellite(true);
    view().refuseSatellite({ code: 498, message: "Token Invalid." });
    expect([view().satellite, readStoredSatellite()]).toEqual([false, false]);
    expect(view().satelliteRefusal?.code).toBe(498);
    // The other tiles' refusals come late: what was said is not said anew.
    view().forgetSatelliteRefusal();
    view().refuseSatellite({ code: 498, message: "Token Invalid." });
    expect(view().satelliteRefusal).toBeNull();
    // Chosen again: what was said is over.
    useRideViewStore.setState({ satelliteRefusal: { code: 403, message: "" } });
    view().setSatellite(true);
    expect(view().satelliteRefusal).toBeNull();
  });
});
