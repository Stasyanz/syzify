// @vitest-environment happy-dom
import { describe, it, expect, vi } from "vitest";

const render = vi.fn();
vi.mock("react-dom/client", () => ({ default: { createRoot: () => ({ render }) } }));
vi.mock("./App", () => ({ default: () => null }));
vi.mock("./lib/theme", () => ({ initTheme: vi.fn() }));
vi.mock("./lib/i18n", () => ({ initLanguage: vi.fn() }));
vi.mock("./lib/externalLinks", () => ({ initExternalLinks: vi.fn() }));
vi.mock("./lib/contextMenu", () => ({ initContextMenuGuard: vi.fn() }));
vi.mock("./lib/windowFullscreen", () => ({ resetWindowFullscreen: vi.fn() }));

describe("main", () => {
  /** What the app sets up before its first render, the right-click guard
   * (#344) and the window out of a ride's full screen (#408) among them. */
  it("sets the window up, then renders the app", async () => {
    await import("./main");
    const { initTheme } = await import("./lib/theme");
    const { initLanguage } = await import("./lib/i18n");
    const { initExternalLinks } = await import("./lib/externalLinks");
    const { initContextMenuGuard } = await import("./lib/contextMenu");
    const { resetWindowFullscreen } = await import("./lib/windowFullscreen");
    for (const init of [initTheme, initLanguage, initExternalLinks, initContextMenuGuard, resetWindowFullscreen]) {
      expect(init).toHaveBeenCalledTimes(1);
    }
    // With no arguments: on in a build, off in development (its own default).
    expect(initContextMenuGuard).toHaveBeenCalledWith();
    expect(render).toHaveBeenCalledTimes(1);
  });
});
