import { describe, expect, it } from "vitest";

import { nextRate, ratesIncluding } from "../player";

describe("a speed that is not one of the offered ones", () => {
  it("is given a place in a list, in order", () => {
    expect(ratesIncluding(1.3)).toContain(1.3);
    expect(ratesIncluding(1.3).indexOf(1.3)).toBe(ratesIncluding(1.3).indexOf(1.25) + 1);
    expect(ratesIncluding(1.5)).toEqual(ratesIncluding(null));
  });

  it("steps to the next one above it, and the fastest steps round to the slowest", () => {
    expect(nextRate(1.3)).toBe(1.5);
    expect(nextRate(1.25)).toBe(1.5);
    expect(nextRate(3)).toBe(0.8);
  });
});
