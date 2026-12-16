import type { QueueItem } from "./types";

/** Match automatic advance. Outside the queue, playback starts at its head. */
export function upNext(queue: QueueItem[] = [], currentId: number | undefined, limit: number) {
  const start = queue.findIndex((item) => item.episode_id === currentId) + 1;
  return queue.slice(start, start + limit);
}
