import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";

import { formatBytes, formatDate, formatDuration } from "../lib/format";
import { api } from "../lib/api";
import { usePlayer, usePlayerProgress } from "../lib/player";
import { useOffline } from "../lib/offlineStore";
import { useEpisodeActions } from "../lib/queries";
import { sanitizeHtml } from "../lib/sanitize";
import { podlinkEpisodeUrl } from "../lib/share";
import type { Episode } from "../lib/types";
import { Artwork } from "./Artwork";
import { ShareButton } from "./ShareButton";
import {
  CheckIcon,
  DeviceIcon,
  DownloadIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  StarIcon,
  TrashIcon,
} from "./Icons";

interface Props {
  episode: Episode;
  /** Feed title, when the row is shown outside its own feed page. */
  showTitle?: string | null;
  /** Needed to build the share link; the pod.link URL is keyed to the feed. */
  feedUrl?: string | null;
  queued?: boolean;
  /** An episode first seen in the last day gets a "new" tag. Keyed off first_seen_at,
   *  never published_at -- a publisher re-stamping pubDate must not light up the inbox. */
  isNew?: boolean;
}

function ProgressLine({ percent }: { percent: number }) {
  if (percent <= 0) return null;
  return (
    <div className="episode-progress" aria-hidden="true">
      <span style={{ width: `${percent}%` }} />
    </div>
  );
}

/** The row of what is loaded in the player follows the player, not the list.
 *
 *  The list's position is only as fresh as its last fetch, and lists are deliberately
 *  not refetched for the routine position reports -- so an hour into an episode this
 *  row's bar was still where it stood when the page loaded, under a player bar that
 *  said otherwise. A component of its own so that only this one row re-renders on the
 *  player's ticks; every other row stays out of the progress context. */
function LiveProgress({ fallbackDuration }: { fallbackDuration: number | null }) {
  const { position, duration } = usePlayerProgress();
  const total = duration || fallbackDuration || 0;
  const percent = total > 0 && position > 0 ? Math.min(100, (position / total) * 100) : 0;
  return <ProgressLine percent={percent} />;
}

export function EpisodeRow({ episode, showTitle, feedUrl, queued, isNew }: Props) {
  const player = usePlayer();
  const actions = useEpisodeActions();
  const [expanded, setExpanded] = useState(false);

  // Lists arrive without show notes (they are most of the payload), so the first expand
  // fetches this one episode. Anything already carrying notes renders them directly.
  const { data: full } = useQuery({
    queryKey: ["episode", episode.id],
    queryFn: () => api.episode(episode.id),
    enabled: expanded && episode.description_html == null,
    staleTime: 5 * 60_000,
  });
  const notesHtml = episode.description_html ?? full?.description_html;
  const shareUrl = podlinkEpisodeUrl(feedUrl, episode.guid);

  const offline = useOffline();
  const onDevice = offline.saved.has(episode.id);
  const savePending = offline.pending.has(episode.id);

  const isCurrent = player.episode?.id === episode.id;
  const isPlaying = isCurrent && player.playing;

  const progress =
    episode.duration_seconds && episode.position_seconds > 0 && !episode.played
      ? Math.min(100, (episode.position_seconds / episode.duration_seconds) * 100)
      : 0;

  const busy =
    actions.download.isPending || actions.removeDownload.isPending || actions.enqueue.isPending;

  return (
    <article
      className={[
        "episode",
        isCurrent ? "is-current" : "",
        episode.played ? "is-played" : "",
      ].join(" ").trim()}
    >
      <Artwork
        className="episode-art"
        src={episode.image_url}
        alt=""
        fallbackText={showTitle ?? episode.title}
      />

      <div className="episode-body">
        {showTitle ? (
          <Link className="episode-show" to={`/feeds/${episode.feed_id}`}>
            {showTitle}
          </Link>
        ) : null}

        <h3
          className="episode-title"
          onClick={() => setExpanded((value) => !value)}
          role="button"
          tabIndex={0}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              setExpanded((value) => !value);
            }
          }}
        >
          {episode.title ?? "Untitled episode"}
        </h3>

        <div className="episode-meta">
          {isNew && !episode.played ? <span className="tag tag-new">new</span> : null}
          {episode.downloaded ? <span className="tag tag-downloaded">downloaded</span> : null}
          <span>{formatDate(episode.published_at)}</span>
          {episode.duration_seconds ? (
            <>
              <span className="dot">·</span>
              <span>{formatDuration(episode.duration_seconds)}</span>
            </>
          ) : null}
          {episode.downloaded && episode.local_bytes ? (
            <>
              <span className="dot">·</span>
              <span>{formatBytes(episode.local_bytes)}</span>
            </>
          ) : null}
          {episode.played ? (
            <>
              <span className="dot">·</span>
              <span>played</span>
            </>
          ) : null}
        </div>

        {isCurrent ? (
          <LiveProgress fallbackDuration={episode.duration_seconds} />
        ) : (
          <ProgressLine percent={progress} />
        )}

        {expanded && notesHtml ? (
          <div
            className="episode-notes"
            /* Sanitised in sanitize.ts: every subresource-fetching element is stripped so
               show notes cannot pull an image straight from a publisher CDN. */
            dangerouslySetInnerHTML={{ __html: sanitizeHtml(notesHtml) }}
          />
        ) : null}
      </div>

      <div className="episode-actions">
        <button
          className="btn-icon"
          title={isPlaying ? "Pause" : "Play"}
          aria-label={isPlaying ? "Pause" : "Play"}
          onClick={() => (isCurrent ? player.toggle() : player.play(episode))}
        >
          {isPlaying ? <PauseIcon /> : <PlayIcon />}
        </button>

        <button
          className={`btn-icon${queued ? " on" : ""}`}
          title={queued ? "Remove from queue" : "Add to queue"}
          aria-label={queued ? "Remove from queue" : "Add to queue"}
          disabled={busy}
          onClick={() =>
            queued
              ? actions.dequeue.mutate(episode.id)
              : actions.enqueue.mutate(episode.id)
          }
        >
          <PlusIcon />
        </button>

        <button
          className={`btn-icon${episode.downloaded ? " on" : ""}`}
          title={episode.downloaded ? "Delete downloaded file" : "Download"}
          aria-label={episode.downloaded ? "Delete downloaded file" : "Download"}
          disabled={busy}
          onClick={() =>
            episode.downloaded
              ? actions.removeDownload.mutate(episode.id)
              : actions.download.mutate(episode.id)
          }
        >
          {episode.downloaded ? <TrashIcon /> : <DownloadIcon />}
        </button>

        {offline.supported && episode.downloaded ? (
          <button
            className={`btn-icon${onDevice ? " on" : ""}`}
            title={onDevice ? "Remove from this device" : "Keep on this device for offline"}
            aria-label={onDevice ? "Remove from this device" : "Keep on this device"}
            disabled={savePending}
            onClick={() =>
              onDevice ? offline.forget(episode.id) : offline.save(episode.id, episode.stream_url)
            }
          >
            {savePending ? <span className="spinner" /> : <DeviceIcon />}
          </button>
        ) : null}

        {shareUrl ? (
          <ShareButton
            url={shareUrl}
            title={episode.title ?? "Episode"}
            showTitle={showTitle}
          />
        ) : null}

        <button
          className={`btn-icon${episode.starred ? " on" : ""}`}
          title={episode.starred ? "Unstar" : "Star"}
          aria-label={episode.starred ? "Unstar" : "Star"}
          onClick={() => actions.setState.mutate({ id: episode.id, starred: !episode.starred })}
        >
          <StarIcon filled={episode.starred} />
        </button>

        <button
          className={`btn-icon${episode.played ? " on" : ""}`}
          title={episode.played ? "Mark unplayed" : "Mark played"}
          aria-label={episode.played ? "Mark unplayed" : "Mark played"}
          onClick={() => actions.setState.mutate({ id: episode.id, played: !episode.played })}
        >
          <CheckIcon />
        </button>
      </div>
    </article>
  );
}
