import { CheckNowButton } from "../components/CheckNowButton";
import { useEffect, useRef, useState } from "react";

import { EpisodeRow } from "../components/EpisodeRow";
import { Empty, ErrorNotice, LoadMore, Loading } from "../components/Loading";
import { clearBadge } from "../lib/badge";
import { useDebounced } from "../lib/debounce";
import { isNewArrival } from "../lib/newness";
import { useEpisodePages, useFeedActions, useFeeds, useQueue } from "../lib/queries";

type Filter = "all" | "unplayed" | "in_progress" | "downloaded";

const FILTERS: { key: Filter; label: string }[] = [
  { key: "unplayed", label: "Unplayed" },
  { key: "in_progress", label: "In progress" },
  { key: "all", label: "All" },
  { key: "downloaded", label: "Downloaded" },
];

export function InboxPage() {
  // Looking at the inbox is what clears the icon. Also on returning to it from another
  // tab or another app, because a push may have arrived while this page sat open behind
  // the lock screen -- coming back to it counts as looking at it.
  useEffect(() => {
    void clearBadge();
    const onVisible = () => {
      if (document.visibilityState === "visible") void clearBadge();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, []);

  const [filter, setFilter] = useState<Filter>("unplayed");
  const [query, setQuery] = useState("");
  const search = useDebounced(query, 250);

  const { items, isLoading, error, hasNextPage, fetchNextPage, isFetchingNextPage } = useEpisodePages({
    limit: 100,
    unplayed: filter === "unplayed" ? true : undefined,
    in_progress: filter === "in_progress" ? true : undefined,
    downloaded: filter === "downloaded" ? true : undefined,
    q: search.trim() || undefined,
  });
  const { data: feeds } = useFeeds();
  const { data: queue } = useQueue();

  // Opening the inbox clears the badge, the way opening a show clears its own. This
  // necessarily zeroes the library tiles too -- the nav badge is their sum, so there is no
  // clearing one without the other.
  //
  // The "new" tags on the rows below are unaffected: isNewArrival keys off the feed's
  // created_at, not its last_seen_at, so what you came to look at stays marked while you
  // read it.
  const { markAllSeen } = useFeedActions();
  const clearedRef = useRef(false);

  useEffect(() => {
    if (clearedRef.current || !feeds) return;
    if (!feeds.some((feed) => feed.active && (feed.new_episode_count ?? 0) > 0)) return;
    clearedRef.current = true;
    markAllSeen.mutate();
  }, [feeds, markAllSeen]);

  const feedsById = new Map((feeds ?? []).map((feed) => [feed.id, feed]));
  const queuedIds = new Set((queue ?? []).map((item) => item.episode_id));

  return (
    <>
      <header className="page-head">
        <div>
          <h1 className="page-title">Inbox</h1>
          <p className="page-subtitle">
            {filter === "in_progress"
              ? "Started and not finished, most recently played first."
              : "Every show, newest first by publication date."}
          </p>
        </div>
        <div className="page-head-actions">
          <CheckNowButton />
        </div>
      </header>

      <div className="search-row">
        <input
          type="search"
          value={query}
          placeholder="Search your subscriptions"
          aria-label="Search episodes"
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>

      <div className="filters">
        {FILTERS.map((option) => (
          <button
            key={option.key}
            className={`chip${filter === option.key ? " on" : ""}`}
            onClick={() => setFilter(option.key)}
          >
            {option.label}
          </button>
        ))}
      </div>

      {isLoading ? (
        <Loading label="Loading episodes" />
      ) : error ? (
        <ErrorNotice error={error} />
      ) : items.length === 0 ? (
        <Empty title="Nothing here">
          <p>
            {search.trim()
              ? `Nothing matches “${search.trim()}”.`
              : filter === "unplayed"
              ? "You are all caught up."
              : filter === "in_progress"
                ? "Nothing half-finished. Episodes you pause partway through show up here."
                : "No episodes match this filter yet."}
          </p>
        </Empty>
      ) : (
        <div className="episode-list">
          {items.map((episode) => (
            <EpisodeRow
              key={episode.id}
              episode={episode}
              showTitle={feedsById.get(episode.feed_id)?.title ?? null}
              feedUrl={feedsById.get(episode.feed_id)?.feed_url}
              queued={queuedIds.has(episode.id)}
              isNew={isNewArrival(episode, feedsById.get(episode.feed_id))}
            />
          ))}
          <LoadMore hasMore={hasNextPage} loading={isFetchingNextPage} onMore={() => void fetchNextPage()} />
        </div>
      )}
    </>
  );
}
