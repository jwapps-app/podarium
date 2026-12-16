import { describe, expect, it } from "vitest";
import type { QueueItem } from "./types";
import { upNext } from "./upNext";

describe("Up next", () => {
  const queue = [10, 30, 20].map((episode_id) => ({ episode_id } as QueueItem));

  it("uses queue order and skips the current and previous items", () => {
    expect(upNext(queue, 30, 3)).toEqual([queue[2]]);
    expect(upNext(queue, 20, 3)).toEqual([]);
  });

  it("starts from the head for a non-queued episode and respects the preview size", () => {
    expect(upNext(queue, 40, 1)).toEqual([queue[0]]);
    expect(upNext(queue, undefined, 2)).toEqual(queue.slice(0, 2));
  });

  it("handles an empty or still loading queue", () => {
    expect(upNext([], 10, 3)).toEqual([]);
    expect(upNext(undefined, 10, 3)).toEqual([]);
  });
});
