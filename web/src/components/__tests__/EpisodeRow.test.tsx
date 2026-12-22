import { render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";

import type { Episode } from "../../lib/types";

/** The bar under a row, and whose word it takes for where the episode is.
 *
 *  The list's position is from its last fetch, and a list is not refetched while an
 *  episode simply plays. So the row of what is loaded in the player has to follow the
 *  player: an hour in, it used to sit where it stood when the page loaded, under a
 *  player bar that said otherwise.
 */
const player = vi.hoisted(() => ({
  current: null as { id: number } | null,
  position: 0,
  duration: 0,
}));

vi.mock("../../lib/player", () => ({
  usePlayer: () => ({ episode: player.current, playing: true, toggle: vi.fn(), play: vi.fn() }),
  usePlayerProgress: () => ({ position: player.position, duration: player.duration }),
}));
vi.mock("../../lib/offlineStore", () => ({
  useOffline: () => ({ saved: new Set<number>(), pending: new Set<number>() }),
}));
vi.mock("../../lib/queries", () => {
  const idle = { isPending: false, mutate: vi.fn() };
  return { useEpisodeActions: () => new Proxy({}, { get: () => idle }) };
});

import { EpisodeRow } from "../EpisodeRow";

const episode = {
  id: 7,
  feed_id: 1,
  guid: "g",
  title: "An episode",
  published_at: null,
  first_seen_at: "2026-12-01T00:00:00Z",
  duration_seconds: 5520,
  downloaded: false,
  stream_url: "/api/stream/7",
  played: false,
  position_seconds: 1500,
  starred: false,
} as unknown as Episode;

function barWidth() {
  const { container } = render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <EpisodeRow episode={episode} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  const bar = container.querySelector<HTMLElement>(".episode-progress span");
  return bar ? parseFloat(bar.style.width) : null;
}

describe("EpisodeRow progress", () => {
  it("follows the player for the episode that is loaded in it", () => {
    player.current = { id: 7 };
    player.position = 4017;
    player.duration = 5628;
    expect(barWidth()).toBeCloseTo((4017 / 5628) * 100, 1);
  });

  it("uses the list's position for every other episode", () => {
    player.current = { id: 99 };
    player.position = 4017;
    player.duration = 5628;
    expect(barWidth()).toBeCloseTo((1500 / 5520) * 100, 1);
  });

  it("falls back to the feed's length until the player knows the real one", () => {
    player.current = { id: 7 };
    player.position = 2760;
    player.duration = 0;
    expect(barWidth()).toBeCloseTo(50, 1);
  });
});
