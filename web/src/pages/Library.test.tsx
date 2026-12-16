// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

const feed = (over: object) => ({
  id: 1, feed_url: "https://example.com/a", title: "A show", author: null, image_url: null,
  active: true, fetch_error: null, fetch_error_count: 0, unplayed_count: 0, new_episode_count: 0,
  ...over,
});
let feeds: object[] = [];

vi.mock("../lib/queries", () => ({ useFeeds: () => ({ data: feeds, isLoading: false, error: null }) }));
vi.mock("../lib/appearance", () => ({ useAppearance: () => ({ theme: "amber", featured: false }) }));
vi.mock("../components/CheckNowButton", () => ({ CheckNowButton: () => null }));
vi.mock("../components/LibraryPlayer", () => ({ LibraryPlayer: () => null }));

import { LibraryPage } from "./Library";

afterEach(cleanup);
const show = () => render(<MemoryRouter><LibraryPage /></MemoryRouter>);

describe("the count on a library tile", () => {
  it("stays after the inbox has been opened, until the episodes are played", () => {
    feeds = [feed({ unplayed_count: 2, new_episode_count: 0 })];
    show();
    expect(screen.getByTitle("2 unplayed").textContent).toBe("2");
  });

  it("goes when nothing is left to play", () => {
    feeds = [feed({ unplayed_count: 0 })];
    show();
    expect(screen.queryByTitle(/unplayed/)).toBeNull();
  });
});
