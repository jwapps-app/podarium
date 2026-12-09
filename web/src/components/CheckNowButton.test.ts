import { describe, expect, it } from "vitest";

import { checkedLabel, checkingLabel } from "./CheckNowButton";

describe("checkedLabel", () => {
  it("says so when nothing arrived", () => {
    expect(checkedLabel({ new_episodes: 0, failed: 0 })).toBe("Nothing new");
  });

  it("counts what arrived", () => {
    expect(checkedLabel({ new_episodes: 1, failed: 0 })).toBe("1 new episode");
    expect(checkedLabel({ new_episodes: 3, failed: 0 })).toBe("3 new episodes");
  });

  it("does not hide a show that could not be reached", () => {
    expect(checkedLabel({ new_episodes: 0, failed: 2 })).toBe("Nothing new · 2 shows failed");
  });
});

describe("checkingLabel", () => {
  it("has nothing to count before the server says how many", () => {
    expect(checkingLabel(undefined)).toBe("Checking…");
    expect(checkingLabel({ running: false, total: 30, done: 30 })).toBe("Checking…");
  });

  it("counts through the shows", () => {
    expect(checkingLabel({ running: true, total: 34, done: 12 })).toBe(
      "Checking shows · 12 of 34",
    );
  });
});
