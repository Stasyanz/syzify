// @vitest-environment happy-dom
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { act, render, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api } from "../../lib/tauri";
import { commandError } from "../../test/commandError";
import { useToastStore } from "../../stores/toastStore";
import { useLanguageStore } from "../../lib/i18n";
import { shownRange, toHeight, toWeight, useUnitsStore } from "../../lib/units";
import { HEIGHT_CM, RiderProfile, WEIGHT_KG, parsedValue, shownValue } from "./RiderProfile";

vi.mock("../../lib/tauri", () => ({
  api: { getRiderProfile: vi.fn(), setRiderProfile: vi.fn() },
}));

const mocked = vi.mocked(api);

function renderBlock() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <RiderProfile />
    </QueryClientProvider>,
  );
}

const field = (label: string) => screen.getByLabelText(label) as HTMLInputElement;

afterEach(() => {
  cleanup();
  useLanguageStore.getState().setPref("system");
  useUnitsStore.setState({ mode: "metric" });
});
beforeEach(() => {
  vi.clearAllMocks();
  useToastStore.setState({ toasts: [] });
  useLanguageStore.getState().setPref("en");
  useUnitsStore.setState({ mode: "metric" });
  mocked.setRiderProfile.mockResolvedValue(undefined);
});

describe("shownValue and parsedValue", () => {
  it("show one decimal at most, in the language's mark", () => {
    const same = (v: number) => v;
    expect(shownValue(null, same)).toBe("");
    expect(shownValue(72, same)).toBe("72");
    expect(shownValue(72.46, same)).toBe("72.5");
    expect(shownValue(72.96, same)).toBe("73");
    act(() => useLanguageStore.getState().setPref("ru"));
    expect(shownValue(72.5, same)).toBe("72,5");
  });

  it("give the limits in the shown unit, inside the stored ones", () => {
    expect(shownRange(WEIGHT_KG, toWeight)).toEqual({ min: 30, max: 250 });
    expect(shownRange(HEIGHT_CM, toHeight)).toEqual({ min: 120, max: 230 });
    useUnitsStore.setState({ mode: "imperial" });
    expect(shownRange(WEIGHT_KG, toWeight)).toEqual({ min: 67, max: 551 });
    expect(shownRange(HEIGHT_CM, toHeight)).toEqual({ min: 48, max: 90 });
  });

  it("read empty as cleared, a comma as the decimal mark, and nothing else", () => {
    expect(parsedValue("  ")).toBeNull();
    expect(parsedValue("72,5")).toBe(72.5);
    expect(parsedValue(" 180 ")).toBe(180);
    expect(parsedValue("heavy")).toBeUndefined();
    expect(parsedValue("1e999")).toBeUndefined();
  });
});

describe("RiderProfile", () => {
  it("shows what is stored and saves what is typed, in kg and cm", async () => {
    mocked.getRiderProfile.mockResolvedValue({ weight_kg: 72.5, height_cm: null });
    renderBlock();
    await waitFor(() => expect(field("Weight").value).toBe("72.5"));
    expect(field("Height").value).toBe("");
    expect(screen.getByText("kg")).toBeTruthy();
    // What each is for is behind its "i", beside the name and not in it:
    // the field is still called by its name alone.
    expect(screen.getAllByRole("note").map((n) => n.getAttribute("aria-label"))).toEqual([
      "For riding a route on a smart trainer. Kept in your vault, with the rest of your data.",
      "Makes climbs as hard as they would be, and is sent to the trainer",
      "Sets the air drag on flats and descents",
    ]);
    expect(screen.getByRole("textbox", { name: "Weight" })).toBe(field("Weight"));
    expect(screen.getByRole("textbox", { name: "Height" })).toBe(field("Height"));
    expect(screen.getByText("cm")).toBeTruthy();

    fireEvent.change(field("Height"), { target: { value: "181" } });
    fireEvent.change(field("Weight"), { target: { value: "" } });
    // The form's main action, as every other form's: the accent button (#379).
    expect(screen.getByRole("button", { name: "Save" }).className).toBe("btn primary");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mocked.setRiderProfile).toHaveBeenCalledWith({ weight_kg: null, height_cm: 181 }));
    await waitFor(() =>
      expect(useToastStore.getState().toasts.map((x) => [x.type, x.message])).toEqual([["success", "Profile saved"]]),
    );
  });

  it("shows and saves in lb and inches, stores kg and cm", async () => {
    useUnitsStore.setState({ mode: "imperial" });
    mocked.getRiderProfile.mockResolvedValue({ weight_kg: 100, height_cm: 177.8 });
    renderBlock();
    await waitFor(() => expect(field("Weight").value).toBe("220.5"));
    expect(field("Height").value).toBe("70");
    expect(screen.getByText("lb")).toBeTruthy();
    expect(screen.getByText("in")).toBeTruthy();

    fireEvent.change(field("Height"), { target: { value: "72" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mocked.setRiderProfile).toHaveBeenCalled());
    const saved = mocked.setRiderProfile.mock.calls[0][0];
    // The weight was left as shown: it keeps the stored value exactly.
    expect(saved.weight_kg).toBe(100);
    expect(saved.height_cm).toBeCloseTo(182.88, 6);

    // Out of range, in the shown unit.
    fireEvent.change(field("Weight"), { target: { value: "600" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Weight must be between 67 and 551 lb");
    fireEvent.change(field("Weight"), { target: { value: "200" } });
    fireEvent.change(field("Height"), { target: { value: "95" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Height must be between 48 and 90 in"));
    expect(mocked.setRiderProfile).toHaveBeenCalledTimes(1);
  });

  it("does not hold an untouched field to the shown limits", async () => {
    // 30 kg is 66.1 lb, below the shown 67: changing only the height saves.
    useUnitsStore.setState({ mode: "imperial" });
    mocked.getRiderProfile.mockResolvedValue({ weight_kg: 30, height_cm: 170 });
    renderBlock();
    await waitFor(() => expect(field("Weight").value).toBe("66.1"));
    fireEvent.change(field("Height"), { target: { value: "68" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mocked.setRiderProfile).toHaveBeenCalled());
    const saved = mocked.setRiderProfile.mock.calls[0][0];
    expect(saved.weight_kg).toBe(30);
    expect(saved.height_cm).toBeCloseTo(172.72, 6);
  });

  it("does not hold an untouched height to the shown limits either", async () => {
    // 120 cm is 47.2 in, below the shown 48: changing only the weight saves.
    useUnitsStore.setState({ mode: "imperial" });
    mocked.getRiderProfile.mockResolvedValue({ weight_kg: 70, height_cm: 120 });
    renderBlock();
    await waitFor(() => expect(field("Height").value).toBe("47.2"));
    fireEvent.change(field("Weight"), { target: { value: "160" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mocked.setRiderProfile).toHaveBeenCalled());
    expect(mocked.setRiderProfile.mock.calls[0][0].height_cm).toBe(120);
  });

  it("clears a stored height when its field is emptied", async () => {
    mocked.getRiderProfile.mockResolvedValue({ weight_kg: 70, height_cm: 175 });
    renderBlock();
    await waitFor(() => expect(field("Height").value).toBe("175"));
    fireEvent.change(field("Height"), { target: { value: " " } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mocked.setRiderProfile).toHaveBeenCalledWith({ weight_kg: 70, height_cm: null }));
  });

  it("takes no input and saves nothing before the profile is there", async () => {
    let answer: (p: { weight_kg: number | null; height_cm: number | null }) => void = () => {};
    mocked.getRiderProfile.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    renderBlock();
    expect(field("Weight").disabled).toBe(true);
    expect(field("Height").disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => answer({ weight_kg: 72, height_cm: null }));
    await waitFor(() => expect(field("Weight").disabled).toBe(false));
    expect(field("Weight").value).toBe("72");
  });

  it("says when the profile cannot be read, and stays shut", async () => {
    mocked.getRiderProfile.mockRejectedValue(commandError(null, "database is locked"));
    renderBlock();
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe("Could not read the profile: database is locked"),
    );
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("refills the fields when the units change", async () => {
    mocked.getRiderProfile.mockResolvedValue({ weight_kg: 100, height_cm: null });
    renderBlock();
    await waitFor(() => expect(field("Weight").value).toBe("100"));
    act(() => useUnitsStore.setState({ mode: "imperial" }));
    await waitFor(() => expect(field("Weight").value).toBe("220.5"));
  });

  it("says what is wrong: not a number here, out of range from the backend", async () => {
    mocked.getRiderProfile.mockResolvedValue({ weight_kg: 70, height_cm: null });
    renderBlock();
    // Wait for the loaded profile in the field, which its effect sets: typing
    // before that would be overwritten by a slow load in a busy run.
    await waitFor(() => expect(field("Weight").value).toBe("70"));
    fireEvent.change(field("Weight"), { target: { value: "heavy" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Enter a number, or leave the field empty")).toBeTruthy();
    expect(mocked.setRiderProfile).not.toHaveBeenCalled();

    // Out of range here, before the backend.
    fireEvent.change(field("Weight"), { target: { value: "400" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Weight must be between 30 and 250 kg")).toBeTruthy();
    expect(mocked.setRiderProfile).not.toHaveBeenCalled();
    // The backend's own refusal, coded, said in the interface language.
    mocked.setRiderProfile.mockRejectedValueOnce(
      commandError("rider.heightOutOfRange", "Height must be between 120 and 230 cm", { min: 120, max: 230 }),
    );
    fireEvent.change(field("Weight"), { target: { value: "80" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Height must be between 120 and 230 cm")).toBeTruthy();
    expect(useToastStore.getState().toasts).toEqual([]);
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("speaks Russian", async () => {
    act(() => useLanguageStore.getState().setPref("ru"));
    mocked.getRiderProfile.mockResolvedValue({ weight_kg: 72.5, height_cm: 181 });
    renderBlock();
    await waitFor(() => expect(field("Вес").value).toBe("72,5"));
    expect(field("Рост").value).toBe("181");
    expect(screen.getByText("Профиль райдера")).toBeTruthy();
    expect(screen.getByText("см")).toBeTruthy();
  });
});
