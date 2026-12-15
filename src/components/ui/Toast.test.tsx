// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { ToastContainer } from "./Toast";
import { useToastStore } from "../../stores/toastStore";
import { useLanguageStore } from "../../lib/i18n";

afterEach(() => {
  cleanup();
  useToastStore.setState({ toasts: [] });
  useLanguageStore.getState().setPref("system");
});

describe("ToastContainer", () => {
  it("shows a toast with a dismiss button that removes it", () => {
    render(<ToastContainer />);
    act(() => {
      useToastStore.getState().addToast("success", "Saved", undefined, true);
    });
    expect(screen.getByText("Saved")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("Dismiss"));
    expect(screen.queryByText("Saved")).toBeNull();
  });

  it("links to a page, and goes away once followed", () => {
    render(
      <MemoryRouter initialEntries={["/training"]}>
        <ToastContainer />
        <Routes>
          <Route path="/training" element={<p>training</p>} />
          <Route path="/activity/:id" element={<p>the ride</p>} />
        </Routes>
      </MemoryRouter>,
    );
    act(() => {
      useToastStore.getState().addToast("success", "Ride saved.", undefined, true, { label: "Open the ride", to: "/activity/r1" });
    });
    fireEvent.click(screen.getByText("Open the ride"));
    expect(screen.getByText("the ride")).toBeTruthy();
    expect(screen.queryByText("Ride saved.")).toBeNull();
  });

  it("names the dismiss button in the interface language (#235)", () => {
    useLanguageStore.getState().setPref("ru");
    render(<ToastContainer />);
    act(() => {
      useToastStore.getState().addToast("info", "Готово", undefined, true);
    });
    expect(screen.getByLabelText("Скрыть")).toBeTruthy();
  });
});
