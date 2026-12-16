import { useState } from "react";
import { Link } from "react-router-dom";

import { Artwork } from "../components/Artwork";
import { CheckNowButton } from "../components/CheckNowButton";
import { PlusIcon } from "../components/Icons";
import { LibraryPlayer } from "../components/LibraryPlayer";
import { Empty, ErrorNotice, Loading } from "../components/Loading";
import { useAppearance } from "../lib/appearance";
import { useFeeds } from "../lib/queries";

export function LibraryPage() {
  const { theme, featured } = useAppearance();
  const [onlyUnplayed, setOnlyUnplayed] = useState(false);
  const { data: feeds, isLoading, error } = useFeeds();

  if (isLoading) return <Loading label="Loading your shows" />;
  if (error) return <ErrorNotice error={error} />;

  const active = (feeds ?? []).filter((feed) => feed.active);
  const showFilters = featured || theme === "paper";
  // Unplayed, not new since last looked at: a show with something waiting in the inbox
  // says so here until it is played, as it does in the iOS app. Counting what was new
  // meant that opening the inbox wiped the number off every tile.
  const visible = showFilters && onlyUnplayed ? active.filter((feed) => feed.unplayed_count) : active;
  const unplayed = active.reduce((n, feed) => n + (feed.unplayed_count ?? 0), 0);
  const inactive = (feeds ?? []).filter((feed) => !feed.active);

  return (
    <>
      <header className="page-head library-head">
        <div>
          <h1 className="page-title">{theme === "paper" ? "Your library" : "Library"}</h1>
          <p className="page-subtitle">
            <span className={showFilters ? "count-in-heading" : ""}>
              {active.length} {active.length === 1 ? "show" : "shows"}
            </span>
            <span className={showFilters ? "" : "new-summary"}>
              {!showFilters && " · "}{unplayed} unplayed
            </span>
          </p>
        </div>
        <div className="page-head-actions">
          {active.length > 0 ? <CheckNowButton compact /> : null}
          <Link className="btn btn-primary" to="/search"><PlusIcon />Add a show</Link>
        </div>
      </header>

      {featured && <LibraryPlayer />}
      {showFilters && active.length > 0 && (
        <div className="shows-heading">
          <h2>Shows</h2>
          <span className="nav-count">{visible.length}</span>
          <select aria-label="Filter shows" value={onlyUnplayed ? "unplayed" : "all"}
            onChange={(event) => setOnlyUnplayed(event.target.value === "unplayed")}>
            <option value="all">All shows</option>
            <option value="unplayed">Unplayed</option>
          </select>
        </div>
      )}
      {active.length === 0 ? (
        <Empty title="No subscriptions yet">
          <p>Find a show by name, or paste a feed URL directly.</p>
          <Link className="btn btn-primary" to="/search" style={{ marginTop: 12 }}>
            Search for a podcast
          </Link>
        </Empty>
      ) : visible.length === 0 ? (
        <Empty title="Nothing unplayed">
          <button className="btn" onClick={() => setOnlyUnplayed(false)}>Show all</button>
        </Empty>
      ) : (
        <div className="feed-grid">
          {visible.map((feed) => (
            <Link key={feed.id} className="feed-card" to={`/feeds/${feed.id}`}>
              <Artwork
                className="feed-art"
                src={feed.image_url}
                alt=""
                fallbackText={feed.title}
              />
              {feed.fetch_error_count > 0 ? (
                <span className="badge badge-error" aria-label="Refresh failed" title={feed.fetch_error ?? "Refresh failed"}>!</span>
              ) : feed.unplayed_count ? (
                <span
                  className="badge"
                  title={`${feed.unplayed_count} unplayed`}
                >
                  {feed.unplayed_count > 99 ? "99+" : feed.unplayed_count}
                </span>
              ) : null}
              <div className="feed-card-title">{feed.title ?? feed.feed_url}</div>
              {feed.author ? <div className="feed-card-author">{feed.author}</div> : null}
            </Link>
          ))}
        </div>
      )}

      {inactive.length > 0 ? (
        <section style={{ marginTop: 34 }}>
          <h2 className="panel-title" style={{ marginBottom: 12 }}>Unsubscribed</h2>
          <p className="panel-hint">
            Hidden from the library, but their episodes and played state are still here.
          </p>
          <div className="feed-grid">
            {inactive.map((feed) => (
              <Link key={feed.id} className="feed-card" to={`/feeds/${feed.id}`} style={{ opacity: 0.55 }}>
                <Artwork className="feed-art" src={feed.image_url} alt="" fallbackText={feed.title} />
                <div className="feed-card-title">{feed.title ?? feed.feed_url}</div>
              </Link>
            ))}
          </div>
        </section>
      ) : null}
    </>
  );
}
