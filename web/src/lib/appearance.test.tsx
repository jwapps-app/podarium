import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppearanceProvider, useAppearance } from "./appearance";

function mount() {
  return renderHook(useAppearance, { wrapper: AppearanceProvider });
}

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  delete document.documentElement.dataset.theme;
});

describe("Appearance", () => {
  it("defaults to Amber and enables the listening panel for Paper", () => {
    const { result } = mount();
    expect(result.current.theme).toBe("amber");
    expect(result.current.featured).toBe(false);
    act(() => result.current.update({ theme: "paper" }));
    expect(document.documentElement.dataset.theme).toBe("paper");
    expect(result.current.featured).toBe(true);
  });

  it("remembers explicit overrides across theme changes and launches", () => {
    const { result, unmount } = mount();
    act(() => result.current.update({ featured: true }));
    act(() => result.current.update({ theme: "paper" }));
    act(() => result.current.update({ featured: false }));
    unmount();
    const restored = mount().result;
    expect(restored.current.theme).toBe("paper");
    expect(restored.current.featured).toBe(false);
    act(() => restored.current.update({ theme: "amber", featured: true }));
    expect(restored.current.featured).toBe(true);
  });

  it("ignores malformed saved preferences", () => {
    localStorage.setItem("podarium.appearance", "{");
    expect(mount().result.current.theme).toBe("amber");
  });

  it("allows a session preference when storage is blocked", () => {
    const blocked = () => { throw new Error("Storage blocked"); };
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(blocked);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(blocked);
    const { result } = mount();
    act(() => result.current.update({ theme: "paper" }));
    expect(result.current.featured).toBe(true);
  });
});
