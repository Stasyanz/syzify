// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { useLanguageStore } from "../../lib/i18n";
import { POWER_ZONE_COLORS } from "../activity/chartZones";
import { PEAK_WINDOWS_S, PowerPeaks } from "./PowerPeaks";

beforeEach(() => act(() => useLanguageStore.getState().setPref("en")));
afterEach(cleanup);

/** Each line of the block: the time, the watts, how long its bar is and of what color. */
const lines = () =>
  screen.getAllByRole("listitem").map((li) => {
    const bar = li.querySelector<HTMLElement>("span > span")!;
    return [li.children[0].textContent, li.children[1].textContent, bar.style.width, bar.style.background];
  });

describe("PowerPeaks (#551)", () => {
  it("is over the times the backend keeps the best power over, in its order", () => {
    expect(PEAK_WINDOWS_S).toEqual([5, 60, 300, 1200, 3600]);
  });

  it("names each time in words, with the best power over it and a bar as long as its share of the best of them, in its zone's color", () => {
    render(<PowerPeaks peakW={[500, 300, 250, null, null]} ftp={250} />);
    // Named as the block is headed, in large letters, and the heading says no number.
    const block = screen.getByRole("region", { name: "Race stats" });
    const heading = screen.getByRole("heading", { name: "Race stats" });
    expect(block.firstElementChild).toBe(heading);
    expect(heading.className).toContain("text-2xl");
    expect(screen.queryByRole("group", { name: "Average power" })).toBeNull();
    expect(block.children).toHaveLength(2);
    expect(lines()).toEqual([
      // 200 % of the FTP: Z7. 120 %: Z5. 100 %: Z4.
      ["5 sec", "500 W", "100%", POWER_ZONE_COLORS[6]],
      ["1 min", "300 W", "60%", POWER_ZONE_COLORS[4]],
      ["5 min", "250 W", "50%", POWER_ZONE_COLORS[3]],
      // The ride has not lasted that long yet: no number, no bar.
      ["20 min", "--", "0%", ""],
      ["1 hour", "--", "0%", ""],
    ]);
  });

  it("draws the bars in the accent's color without an FTP, and none at the ride's start", () => {
    const { rerender } = render(<PowerPeaks peakW={[200, 100, null, null, null]} ftp={null} />);
    expect(lines().slice(0, 2)).toEqual([
      ["5 sec", "200 W", "100%", ""],
      ["1 min", "100 W", "50%", ""],
    ]);
    expect(screen.getAllByRole("listitem")[0].querySelector("span > span")!.className).toContain("bg-accent");
    // Nothing ridden: every bar is empty, and nothing is divided by nothing.
    rerender(<PowerPeaks peakW={[null, null, null, null, null]} ftp={250} />);
    expect(lines().map((line) => line.slice(1))).toEqual(Array.from({ length: 5 }, () => ["--", "0%", ""]));
    // Fewer than the backend tells of (an older one): the rest are not ridden.
    rerender(<PowerPeaks peakW={[180]} ftp={null} />);
    expect(lines().map((line) => line[1])).toEqual(["180 W", "--", "--", "--", "--"]);
  });

  it("names the times and the block in the rider's language", () => {
    act(() => useLanguageStore.getState().setPref("ru"));
    render(<PowerPeaks peakW={[null, null, null, null, null]} ftp={null} />);
    expect(screen.getByRole("heading").textContent).toBe("Статистика заезда");
    expect(lines().map((line) => line[0])).toEqual(["5 с", "1 мин", "5 мин", "20 мин", "1 час"]);
  });
});
