import { useState } from "react";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { SpeedPicker } from "../SpeedPicker";

function PlayerSpeed() {
  const [rate, setRate] = useState(1.25);
  return <SpeedPicker rate={rate} onChange={setRate} />;
}

describe("direct web playback speed selection", () => {
  it("opens on the saved speed and chooses another rate without cycling", async () => {
    const user = userEvent.setup();
    render(<PlayerSpeed />);

    await user.click(screen.getByRole("button", { name: "Playback speed: 1.25×" }));
    const menu = within(screen.getByRole("menu", { name: "Playback speed" }));
    expect(menu.getByRole("menuitemradio", { checked: true }).textContent).toContain("1.25×");
    await user.click(menu.getByRole("menuitemradio", { name: "2.3×" }));

    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Playback speed: 2.3×" }));
  });

  it("accepts an option click after focus clears, as requested in the Safari review", async () => {
    const user = userEvent.setup();
    render(<PlayerSpeed />);

    await user.click(screen.getByRole("button", { name: "Playback speed: 1.25×" }));
    const selected = screen.getByRole("menuitemradio", { checked: true });
    act(() => selected.blur());
    fireEvent.click(screen.getByRole("menuitemradio", { name: "1.3×" }));

    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Playback speed: 1.3×" }));
  });

  it("moves to the next higher option without applying it until Enter", async () => {
    const user = userEvent.setup();
    render(<PlayerSpeed />);
    const trigger = screen.getByRole("button", { name: "Playback speed: 1.25×" });
    trigger.focus();
    await user.keyboard("{ArrowDown}{ArrowDown}");
    expect(document.activeElement).toBe(screen.getByRole("menuitemradio", { name: "1.3×" }));
    expect(screen.getByRole("menuitemradio", { name: "1.25×", checked: true })).toBeTruthy();
    await user.keyboard("{Escape}");
    expect(document.activeElement).toBe(trigger);
    expect(screen.queryByRole("menu")).toBeNull();
    await user.keyboard("{Enter}{ArrowDown}{Enter}");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Playback speed: 1.3×" }));
  });
});
