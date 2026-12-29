import { useEffect, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";

import { Artwork } from "../components/Artwork";
import { EpisodeRow } from "../components/EpisodeRow";
import { RefreshIcon } from "../components/Icons";
import { Empty, ErrorNotice, LoadMore, Loading } from "../components/Loading";
import { formatRelativeExact } from "../lib/format";
import { isNewArrival } from "../lib/newness";
import { ratesIncluding } from "../lib/player";
import { useEpisodePages, useFeed, useFeedActions, useQueue, useSettings } from "../lib/queries";
import { toPlainText } from "../lib/sanitize";
import type { RetentionMode } from "../lib/types";

export function FeedDetailPage() {
  const { id } = useParams();
  const feedId = Number(id);
  const navigate = useNavigate();

  const { data: feed, isLoading, error } = useFeed(feedId);
  const { data: globals } = useSettings();
  const { data: queue } = useQueue();
  const actions = useFeedActions();

  const [showUnplayedOnly, setShowUnplayedOnly] = useState(false);
  const [showSettings, setShowSettings] = useState(false);

  const { items: episodes, hasNextPage, fetchNextPage, isFetchingNextPage } = useEpisodePages({
    feed_id: feedId,
    limit: 100,
    unplayed: showUnplayedOnly ? true : undefined,
  });

  // Opening the show takes its arrivals off the count beside Inbox. Once per visit, and only after the feed has
  // actually loaded, so a failed load does not silently mark it seen.
  const markedRef = useRef<number | null>(null);
  const markSeen = actions.markSeen;
  useEffect(() => {
    if (!feed || markedRef.current === feed.id) return;
    if (!feed.new_episode_count) return;
    markedRef.current = feed.id;
    markSeen.mutate(feed.id);
  }, [feed, markSeen]);

  if (isLoading) return <Loading label="Loading show" />;
  if (error) return <ErrorNotice error={error} />;
  if (!feed) return <ErrorNotice error={new Error("Show not found")} />;

  const queuedIds = new Set((queue ?? []).map((item) => item.episode_id));

  const unsubscribe = (purge: boolean) => {
    const message = purge
      ? `Unsubscribe from "${feed.title ?? feed.feed_url}" and delete its downloaded audio?\n\nThis removes the show and its episode history.`
      : `Unsubscribe from "${feed.title ?? feed.feed_url}"?\n\nDownloaded audio is deleted along with it; use "Make inactive" instead if you want to keep everything.`;
    if (!window.confirm(message)) return;
    actions.unsubscribe.mutate({ id: feed.id, purge }, { onSuccess: () => navigate("/") });
  };

  return (
    <>
      <header className="feed-header">
        <Artwork
          className="feed-art"
          src={feed.image_url}
          alt={feed.title ?? feed.feed_url}
          fallbackText={feed.title}
        />

        <div className="feed-header-body">
          <h1 className="page-title">{feed.title ?? feed.feed_url}</h1>
          {feed.author ? <div className="feed-meta">{feed.author}</div> : null}

          <div className="feed-meta">
            {feed.episode_count ?? 0} episodes
            {feed.unplayed_count ? ` · ${feed.unplayed_count} unplayed` : null}
            {" · "}
            refreshed {formatRelativeExact(feed.last_fetched_at)}
            {feed.effective_auto_download_count > 0
              ? ` · auto-downloading ${feed.effective_auto_download_count} newest` +
                (feed.auto_download_count === null ? " (global)" : "")
              : feed.effective_auto_download_count === 0
                ? ` · streams on demand` + (feed.auto_download_count === null ? " (global)" : "")
              : null}
          </div>

          {feed.description ? (
            <p className="feed-description">{toPlainText(feed.description, 420)}</p>
          ) : null}

          <div className="feed-actions">
            <button
              className="btn"
              onClick={() => actions.refresh.mutate(feed.id)}
              disabled={actions.refresh.isPending}
            >
              <RefreshIcon style={{ width: 15, height: 15 }} />
              {actions.refresh.isPending ? "Refreshing…" : "Refresh now"}
            </button>
            <button className="btn" onClick={() => setShowSettings((value) => !value)}>
              {showSettings ? "Hide settings" : "Settings"}
            </button>
            <button
              className="btn"
              disabled={actions.markAllPlayed.isPending}
              onClick={() => {
                // Confirmed because it touches every episode and there is no undo beyond
                // running it back the other way.
                if (
                  window.confirm(
                    `Mark all ${feed.episode_count ?? 0} episodes of ${feed.title ?? "this show"} as played?`,
                  )
                ) {
                  actions.markAllPlayed.mutate({ id: feed.id, played: true });
                }
              }}
            >
              {actions.markAllPlayed.isPending ? "Marking…" : "Mark all played"}
            </button>
            <button className="btn btn-danger" onClick={() => unsubscribe(true)}>
              Unsubscribe
            </button>
          </div>
        </div>
      </header>

      {feed.fetch_error ? (
        <div className="notice notice-error" style={{ marginBottom: 18 }}>
          <strong>Last refresh failed</strong> ({feed.fetch_error_count} in a row, backing off).
          <div className="mono" style={{ marginTop: 6 }}>{feed.fetch_error}</div>
        </div>
      ) : null}

      {showSettings ? (
        <FeedSettings
          feed={feed}
          globalMode={globals?.global_retention_mode}
          globalDays={globals?.global_retention_days}
          globalAutoDownload={globals?.global_auto_download_count}
          globalRate={globals?.default_playback_rate}
          onSave={(body) => actions.update.mutate({ id: feed.id, ...body })}
          saving={actions.update.isPending}
        />
      ) : null}

      <div className="filters" style={{ marginTop: 22 }}>
        <button
          className={`chip${showUnplayedOnly ? "" : " on"}`}
          onClick={() => setShowUnplayedOnly(false)}
        >
          All episodes
        </button>
        <button
          className={`chip${showUnplayedOnly ? " on" : ""}`}
          onClick={() => setShowUnplayedOnly(true)}
        >
          Unplayed
        </button>
      </div>

      {episodes.length === 0 ? (
        <Empty title="No episodes">
          <p>Try refreshing the feed.</p>
        </Empty>
      ) : (
        <div className="episode-list">
          {episodes.map((episode) => (
            <EpisodeRow
              key={episode.id}
              episode={episode}
              feedUrl={feed.feed_url}
              queued={queuedIds.has(episode.id)}
              isNew={isNewArrival(episode, feed)}
            />
          ))}
          <LoadMore hasMore={hasNextPage} loading={isFetchingNextPage} onMore={() => void fetchNextPage()} />
        </div>
      )}
    </>
  );
}

interface SettingsProps {
  feed: {
    auto_download_count: number | null;
    retention_mode: RetentionMode | null;
    retention_days: number | null;
    playback_rate: number | null;
    notify: boolean;
    trim_silence: boolean | null;
    normalize_audio: boolean | null;
    skip_sponsor_chapters: boolean | null;
    intro_skip_seconds: number;
    outro_skip_seconds: number;
    active: boolean;
  };
  globalMode: RetentionMode | undefined;
  globalDays: number | undefined;
  globalAutoDownload: number | undefined;
  globalRate: number | undefined;
  saving: boolean;
  onSave: (body: {
    auto_download_count?: number;
    retention_mode?: RetentionMode;
    retention_days?: number;
    active?: boolean;
    clear_retention_mode?: boolean;
    clear_retention_days?: boolean;
    clear_auto_download_count?: boolean;
    playback_rate?: number;
    clear_playback_rate?: boolean;
    notify?: boolean;
    trim_silence?: boolean;
    normalize_audio?: boolean;
    skip_sponsor_chapters?: boolean;
    clear_trim_silence?: boolean;
    clear_normalize_audio?: boolean;
    clear_skip_sponsor_chapters?: boolean;
    intro_skip_seconds?: number;
    outro_skip_seconds?: number;
  }) => void;
}

const MODE_LABELS: Record<RetentionMode, string> = {
  after_played: "Delete after played",
  after_download: "Delete after download",
  never: "Keep forever",
};

function FeedSettings({
  feed,
  globalMode,
  globalDays,
  globalAutoDownload,
  globalRate,
  saving,
  onSave,
}: SettingsProps) {
  // "" is inherit; otherwise download automatically or stream on demand, which the
  // server stores as a count and as zero.
  const [fetchMode, setFetchMode] = useState<"" | "auto" | "demand">(
    feed.auto_download_count === null ? "" : feed.auto_download_count > 0 ? "auto" : "demand",
  );
  const [autoDownload, setAutoDownload] = useState(
    feed.auto_download_count ? String(feed.auto_download_count) : String(globalAutoDownload || 5),
  );
  // "" is not the same as 0 here: it means inherit the global, which is a real state.
  const [mode, setMode] = useState<RetentionMode | "">(feed.retention_mode ?? "");
  const [days, setDays] = useState(feed.retention_days === null ? "" : String(feed.retention_days));
  const [active, setActive] = useState(feed.active);
  const [notify, setNotify] = useState(feed.notify);
  // "" is inherit, "on"/"off" are explicit -- a tri-state, like retention above.
  const [trim, setTrim] = useState(feed.trim_silence === null ? "" : String(feed.trim_silence));
  const [normalize, setNormalize] = useState(
    feed.normalize_audio === null ? "" : String(feed.normalize_audio),
  );
  const [skipSponsors, setSkipSponsors] = useState(
    feed.skip_sponsor_chapters === null ? "" : String(feed.skip_sponsor_chapters),
  );
  const [intro, setIntro] = useState(String(feed.intro_skip_seconds));
  const [outro, setOutro] = useState(String(feed.outro_skip_seconds));
  // "" is inherit here too. Speed is the setting that varies most by show: a dense
  // interview holds up at 1.5x where a scripted narrative does not.
  const [rate, setRate] = useState(feed.playback_rate === null ? "" : String(feed.playback_rate));

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    onSave({
      ...(fetchMode === ""
        ? { clear_auto_download_count: true }
        : {
            auto_download_count:
              fetchMode === "demand" ? 0 : Math.max(1, Number(autoDownload) || 1),
          }),
      active,
      ...(mode === "" ? { clear_retention_mode: true } : { retention_mode: mode }),
      ...(days === "" ? { clear_retention_days: true } : { retention_days: Number(days) }),
      ...(rate === "" ? { clear_playback_rate: true } : { playback_rate: Number(rate) }),
      notify,
      intro_skip_seconds: Math.max(0, Number(intro) || 0),
      outro_skip_seconds: Math.max(0, Number(outro) || 0),
      ...(trim === "" ? { clear_trim_silence: true } : { trim_silence: trim === "true" }),
      ...(normalize === ""
        ? { clear_normalize_audio: true }
        : { normalize_audio: normalize === "true" }),
      ...(skipSponsors === ""
        ? { clear_skip_sponsor_chapters: true }
        : { skip_sponsor_chapters: skipSponsors === "true" }),
    });
  };

  return (
    <form className="panel" onSubmit={submit}>
      <div className="panel-title">Show settings</div>
      <p className="panel-hint">
        Anything left blank inherits the global setting
        {globalMode ? ` (${MODE_LABELS[globalMode].toLowerCase()}, ${globalDays} days)` : ""}.
      </p>

      <div className="field-row">
        <div className="field">
          <label htmlFor="fetch">New episodes</label>
          <select
            id="fetch"
            value={fetchMode}
            onChange={(event) => setFetchMode(event.target.value as "" | "auto" | "demand")}
          >
            <option value="">
              {globalAutoDownload === undefined
                ? "Inherit global"
                : globalAutoDownload > 0
                  ? `Inherit global (download ${globalAutoDownload})`
                  : "Inherit global (stream on demand)"}
            </option>
            <option value="auto">Download automatically</option>
            <option value="demand">Stream on demand</option>
          </select>
          {fetchMode === "auto" ? (
            <input
              id="auto"
              type="number"
              min={1}
              aria-label="How many of the newest episodes to keep downloaded"
              title="How many of the newest episodes to keep downloaded"
              style={{ marginTop: 6 }}
              value={autoDownload}
              onChange={(event) => setAutoDownload(event.target.value)}
            />
          ) : null}
          <div className="field-hint">
            Blank follows the global default. Keeps exactly this many recent episodes on
            disk — lowering it removes the excess, and 0 reclaims everything. Queued
            episodes and hand-picked downloads are never removed, and a show set to keep
            forever is left alone.
          </div>
        </div>

        <div className="field">
          <label htmlFor="mode">Retention</label>
          <select id="mode" value={mode} onChange={(event) => setMode(event.target.value as RetentionMode | "")}>
            <option value="">Inherit global</option>
            <option value="after_played">Delete after played</option>
            <option value="after_download">Delete after download</option>
            <option value="never">Keep forever</option>
          </select>
        </div>

        <div className="field">
          <label htmlFor="days">Keep for (days)</label>
          <input
            id="days"
            type="number"
            min={0}
            placeholder="Inherit global"
            value={days}
            onChange={(event) => setDays(event.target.value)}
          />
        </div>
      </div>

      <div className="field">
        <label htmlFor="feed-rate">Playback speed</label>
        <select id="feed-rate" value={rate} onChange={(event) => setRate(event.target.value)}>
          <option value="">
            {globalRate === undefined ? "Inherit global" : `Inherit global (${globalRate}\u00d7)`}
          </option>
          {ratesIncluding(rate === "" ? null : Number(rate)).map((value) => (
            <option key={value} value={value}>
              {value}&times;
            </option>
          ))}
        </select>
        <div className="field-hint">
          Every episode of this show starts at this speed. The player&rsquo;s speed button
          still overrides it for the episode you are listening to.
        </div>
      </div>

      <div className="field-row">
        <div className="field">
          <label htmlFor="trim">Trim silence</label>
          <select id="trim" value={trim} onChange={(event) => setTrim(event.target.value)}>
            <option value="">Inherit global</option>
            <option value="true">On</option>
            <option value="false">Off</option>
          </select>
        </div>

        <div className="field">
          <label htmlFor="normalize">Level loudness</label>
          <select
            id="normalize"
            value={normalize}
            onChange={(event) => setNormalize(event.target.value)}
          >
            <option value="">Inherit global</option>
            <option value="true">On</option>
            <option value="false">Off</option>
          </select>
        </div>

        <div className="field">
          <label htmlFor="skip-sponsors">Skip sponsor chapters</label>
          <select
            id="skip-sponsors"
            value={skipSponsors}
            onChange={(event) => setSkipSponsors(event.target.value)}
          >
            <option value="">Inherit global</option>
            <option value="true">On</option>
            <option value="false">Off</option>
          </select>
        </div>
      </div>

      <div className="field-row">
        <div className="field">
          <label htmlFor="intro">Skip intro (seconds)</label>
          <input
            id="intro"
            type="number"
            min={0}
            value={intro}
            onChange={(event) => setIntro(event.target.value)}
          />
          <div className="field-hint">
            For a show that opens with the same music or ad read every week. Starting an
            episode from the beginning jumps past this.
          </div>
        </div>

        <div className="field">
          <label htmlFor="outro">Skip outro (seconds)</label>
          <input
            id="outro"
            type="number"
            min={0}
            value={outro}
            onChange={(event) => setOutro(event.target.value)}
          />
          <div className="field-hint">
            Trailing credits or a standing sign-off. The episode counts as finished this
            far from the end, and the queue moves on.
          </div>
        </div>
      </div>

      <label className="check">
        <input type="checkbox" checked={notify} onChange={(event) => setNotify(event.target.checked)} />
        Notify me about new episodes of this show
      </label>
      <div className="field-hint" style={{ marginTop: -6, marginBottom: 14 }}>
        Worth turning off for anything that publishes daily or hourly. One show at that
        cadence produces a notification around the clock and buries every other show&rsquo;s.
        New episodes still arrive either way — this only silences the alert.
      </div>

      <label className="check" style={{ marginBottom: 16 }}>
        <input type="checkbox" checked={active} onChange={(event) => setActive(event.target.checked)} />
        Active — refresh this feed on schedule and show it in the library
      </label>

      <button className="btn btn-primary" type="submit" disabled={saving}>
        {saving ? "Saving…" : "Save settings"}
      </button>
    </form>
  );
}
