import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { en } from "../locales/en";
import { ru } from "../locales/ru";
import { it as it_ } from "../locales/it";
import { describe, it, expect } from "vitest";
import { canBegin, devicesFor, effortOf, firstTarget, MAX_TARGET, pedalAddresses, powerZone, splitUnit, stepTarget, trainingSupported } from "./training";

describe("the ANT+ stick's refusal on Linux", () => {
  it("sends the user to a README section that is there, in every language", () => {
    const readme = readFileSync(resolve(__dirname, "../../README.md"), "utf8");
    expect(readme).toContain("#### ANT+ stick on Linux");
    for (const dict of [en, ru, it_]) {
      expect(dict["training.setup.stickNoAccess"]).toContain("ANT+ stick on Linux");
    }
  });
});

describe("ERG targets", () => {
  it("start at an easy effort and step within the range", () => {
    expect(firstTarget(244)).toBe(160);
    expect(firstTarget(null)).toBe(150);
    expect(firstTarget(0)).toBe(150);
    expect(stepTarget(150, 10)).toBe(160);
    expect(stepTarget(15, -10)).toBe(10);
    expect(stepTarget(MAX_TARGET - 5, 10)).toBe(MAX_TARGET);
  });
});
import type { FoundDevice, TrainingLive } from "./types";

describe("effortOf", () => {
  it("is the power as a share of the FTP, and nothing without either", () => {
    expect(effortOf(381, 254)).toBeCloseTo(1.5, 9);
    expect(effortOf(0, 254)).toBe(0);
    expect(effortOf(null, 254)).toBeNull();
    expect(effortOf(200, null)).toBeNull();
    expect(effortOf(200, 0)).toBeNull();
    expect(effortOf(200, -5)).toBeNull();
  });
});

describe("powerZone", () => {
  it("is the Coggan zone at the FTP, a ceiling in its own zone", () => {
    expect(powerZone(100, 250)).toBe(1);
    expect(powerZone(137.5, 250)).toBe(1); // 55 %
    expect(powerZone(138, 250)).toBe(2);
    expect(powerZone(210, 254)).toBe(3);
    expect(powerZone(250, 250)).toBe(4);
    expect(powerZone(290, 250)).toBe(5);
    expect(powerZone(360, 250)).toBe(6);
    expect(powerZone(800, 250)).toBe(7);
  });

  it("is nothing without watts or an FTP", () => {
    expect(powerZone(null, 250)).toBeNull();
    expect(powerZone(200, null)).toBeNull();
    expect(powerZone(200, 0)).toBeNull();
  });
});

describe("devices and the start", () => {
  const found: FoundDevice[] = [
    { role: "trainer", radio: "ble", address: "T", name: "AVANTI COG", other_side: null, lone_side: false },
    { role: "pedals", radio: "ble", address: "P", name: null, other_side: null, lone_side: false },
    { role: "strap", radio: "ble", address: "H", name: "HRM-Pro", other_side: null, lone_side: false },
  ];

  it("rides on macOS and Linux", () => {
    expect(trainingSupported("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)")).toBe(true);
    expect(trainingSupported("Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15")).toBe(true);
    expect(trainingSupported("Mozilla/5.0 (Windows NT 10.0; Win64; x64)")).toBe(false);
    expect(typeof trainingSupported()).toBe("boolean");
  });

  it("links both sides of a pedal pair", () => {
    const pair: FoundDevice[] = [{ role: "pedals", radio: "ble", address: "PL", name: "ASSIOMA55430", other_side: "PR", lone_side: false }];
    expect(pedalAddresses(pair, "PL")).toEqual(["PL", "PR"]);
    expect(pedalAddresses(found, "P")).toEqual(["P"]);
    expect(pedalAddresses(found, null)).toEqual([]);
    expect(pedalAddresses(null, "P")).toEqual([]); // nothing searched yet
    expect(pedalAddresses(found, "T")).toEqual([]); // a trainer is no pedal
  });

  it("lists the devices of a role", () => {
    expect(devicesFor(found, "pedals").map((d) => d.address)).toEqual(["P"]);
    expect(devicesFor([], "trainer")).toEqual([]);
  });

  it("lets the ride begin once the trainer is heard while pairing", () => {
    const at = (phase: TrainingLive["phase"], state: "connected" | "searching") =>
      ({ phase, links: [{ role: "trainer", state, name: null, problem: null, detail: null }] }) as unknown as TrainingLive;
    expect(canBegin(at("pairing", "connected"))).toBe(true);
    expect(canBegin(at("pairing", "searching"))).toBe(false);
    expect(canBegin(at("riding", "connected"))).toBe(false);
  });
});

describe("splitUnit (#325)", () => {
  it("splits a value at its unit, in any language and grouping", () => {
    expect(splitUnit("182 bpm")).toEqual(["182", "bpm"]);
    expect(splitUnit("42.3 km/h")).toEqual(["42.3", "km/h"]);
    expect(splitUnit("120 уд/мин")).toEqual(["120", "уд/мин"]);
    // A grouped number keeps its group space (a no-break one too).
    expect(splitUnit("1,234 W")).toEqual(["1,234", "W"]);
    expect(splitUnit("1\u00a0234 Вт")).toEqual(["1\u00a0234", "Вт"]);
  });

  it("leaves a value with no unit whole", () => {
    expect(splitUnit("1:23:45")).toEqual(["1:23:45", null]);
    expect(splitUnit("--")).toEqual(["--", null]);
    // A grouped number with no unit is one number, not "1" and "234".
    expect(splitUnit("1 234")).toEqual(["1 234", null]);
    expect(splitUnit("")).toEqual(["", null]);
  });
});
