import { describe, expect, it } from "vitest";

import { nextRate, ratesIncluding } from "../player";

describe("web playback speeds in tenths", () => {
  it("offers every tenth from 0.5× to 3× plus the 1.25× and 1.75× review requests", () => {
    expect(ratesIncluding(null)).toEqual([
      0.5, 0.6, 0.7, 0.8, 0.9, 1, 1.1, 1.2, 1.25, 1.3, 1.4, 1.5, 1.6, 1.7,
      1.75, 1.8, 1.9, 2, 2.1, 2.2, 2.3, 2.4, 2.5, 2.6, 2.7, 2.8, 2.9, 3,
    ]);
  });

  it("includes an existing off-grid setting between its neighboring rates", () => {
    const options = ratesIncluding(1.15);
    const saved = options.indexOf(1.15);
    expect(options.slice(saved - 1, saved + 2)).toEqual([1.1, 1.15, 1.2]);
    expect(ratesIncluding(1.3)).toEqual(ratesIncluding(null));
  });

  it("keeps upstream's next-higher and wraparound behavior on the finer grid", () => {
    expect(nextRate(1.3)).toBe(1.4);
    expect(nextRate(1.25)).toBe(1.3);
    expect(nextRate(3)).toBe(0.5);
  });
});
