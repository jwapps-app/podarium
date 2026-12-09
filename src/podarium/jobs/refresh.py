"""Feed refresh.

Refresh is idempotent: running it twice over the same document changes nothing. That
property depends on two rules that are easy to break by accident, so they are enforced in
one place, ``_apply_parsed_episode``:

1. ``first_seen_at`` is written when the row is created and never again.
2. Played state is never touched here at all.

The failure mode both rules prevent is real. A publisher migrating hosts (Anchor to
Megaphone, as PBD Podcast did) re-stamps ``pubDate`` on its whole back catalogue. If
"new" keyed off ``published_at``, the entire archive would resurface as unplayed and, on
a feed with ``auto_download_count``, immediately re-download.
"""

from __future__ import annotations

import asyncio
import logging
from datetime import UTC, datetime, timedelta

from sqlalchemy import select, true
from sqlalchemy.ext.asyncio import AsyncSession

from podarium import push
from podarium.config import get_settings
from podarium.clients.feedfetch import ParsedEpisode, fetch_feed, FetchResult
from podarium.db import get_sessionmaker
from podarium.jobs.artwork import ensure_feed_artwork
from podarium.metrics import episodes_discovered_total, feed_refresh_total
from podarium.jobs.retention import purge_episode
from podarium.clients import pushrelay
from podarium.models import (
    ApnsDevice,
    DownloadJob,
    Episode,
    EpisodeState,
    Feed,
    JobSource,
    QueueItem,
    RetentionMode,
    User,
)
from podarium.services import (
    effective_auto_download_count,
    effective_retention,
    enqueue_download,
    get_app_settings,
    unseen_episode_count,
    without_large_text,
)

log = logging.getLogger(__name__)

MAX_BACKOFF_DOUBLINGS = 6

# How many feeds one refresh pass fetches at the same time.
REFRESH_CONCURRENCY = 4

# How long the relay may keep refusing a phone before it is forgotten. The relay reports
# a dead token and an APNs outage with the same status, so a single refusal is not
# evidence of anything; days of them are. The app re-registers on its next launch either
# way, so forgetting too early costs notifications and forgetting too late costs one
# wasted relay request per pass.
FORGET_DEVICE_AFTER = timedelta(days=3)

# How far a publisher's declared size may drift from what we downloaded before it is worth
# saying so. Generous, because the declared length is unreliable in both directions: this
# should catch a re-cut episode, not an inaccurate <enclosure length>.
REPLACED_AUDIO_TOLERANCE = 0.10


class RefreshOutcome:
    __slots__ = ("new_episodes", "updated_episodes", "not_modified", "error")

    def __init__(self) -> None:
        self.new_episodes = 0
        self.updated_episodes = 0
        self.not_modified = False
        self.error: str | None = None


def _apply_parsed_episode(episode: Episode, parsed: ParsedEpisode) -> bool:
    """Copy display fields onto an existing row. Returns True if anything changed.

    Deliberately absent: first_seen_at, local_path, downloaded_at, purged_at, and every
    column of episode_state. A refresh describes what the publisher says about an episode,
    not what this server has done with it.
    """
    changed = False
    for attr, value in (
        ("title", parsed.title),
        ("description_html", parsed.description_html),
        ("image_url", parsed.image_url),
        ("episode_number", parsed.episode_number),
        ("season", parsed.season),
        ("explicit", parsed.explicit),
        ("published_at", parsed.published_at),
        ("duration_seconds", parsed.duration_seconds),
        ("enclosure_url", parsed.enclosure_url),
        ("enclosure_type", parsed.enclosure_type),
        ("enclosure_bytes", parsed.enclosure_bytes),
        ("chapters_url", parsed.chapters_url),
        ("transcript_url", parsed.transcript_url),
        ("transcript_type", parsed.transcript_type),
    ):
        if value is None:
            # A field missing from this render of the feed is not an instruction to erase
            # what we already know.
            continue
        if getattr(episode, attr) != value:
            # What was fetched from the old address does not describe the new one. The
            # cache is per episode, not per address, so it is cleared here or never.
            if attr == "chapters_url":
                episode.chapters_json = None
                episode.chapters_fetched_at = None
            elif attr == "transcript_url":
                episode.transcript_text = None
                episode.transcript_fetched_at = None
            setattr(episode, attr, value)
            changed = True
    return changed


def _note_replaced_audio(episode: Episode, parsed: ParsedEpisode) -> None:
    """Notice when the publisher's copy stops matching the one on disk.

    Nobody else can tell you this: a commercial app streams, so it simply plays whatever
    the publisher is serving today. Holding the file makes the change visible -- an ad
    re-insert, a quiet edit, a retraction.

    Compared on the declared length rather than by refetching, because refetching every
    episode of every feed on every refresh to checksum it would be absurd. The declared
    length is approximate -- dynamic ad insertion makes it drift, which is why it was never
    trusted to reject a download -- so this needs a margin, and it reports a suspicion
    rather than a fact.
    """
    if episode.local_bytes is None or not parsed.enclosure_bytes:
        return
    if episode.replaced_at is not None:
        return

    # A percentage, not a fixed number of bytes: an ad swap in a five-minute bulletin and
    # one in a four-hour interview are different sizes and the same event.
    drift = abs(parsed.enclosure_bytes - episode.local_bytes) / episode.local_bytes
    if drift > REPLACED_AUDIO_TOLERANCE:
        episode.replaced_at = datetime.now(UTC)
        log.info(
            "episode %s looks re-cut: feed now declares %s bytes, we hold %s",
            episode.id,
            parsed.enclosure_bytes,
            episode.local_bytes,
        )


async def _window_episode_ids(session: AsyncSession, feed: Feed, count: int) -> list[int]:
    """The newest ``count`` episodes that auto-download is responsible for.

    Purged episodes are excluded so that retention deleting something recent is not
    immediately undone by the next refresh re-downloading it.
    """
    if count <= 0:
        return []
    return list(
        (
            await session.execute(
                select(Episode.id)
                .where(Episode.feed_id == feed.id)
                .where(Episode.purged_at.is_(None))
                .where(Episode.enclosure_url.is_not(None))
                .order_by(Episode.published_at.desc().nullslast(), Episode.id.desc())
                .limit(count)
            )
        ).scalars()
    )


async def _protected_episode_ids(session: AsyncSession, feed: Feed) -> set[int]:
    """Downloads that auto-download must not remove, whatever the window says.

    Anything in the queue or starred, the same rule retention follows. And anything you
    asked for yourself: a download you started by hand, or that a queue insert started for
    you, is not auto-download's to take back just because a newer episode pushed it out of
    the window.
    """
    queued = set(
        (await session.execute(select(QueueItem.episode_id))).scalars()
    )

    starred = set(
        (
            await session.execute(
                select(EpisodeState.episode_id).where(EpisodeState.starred.is_(True))
            )
        ).scalars()
    )

    requested = set(
        (
            await session.execute(
                select(DownloadJob.episode_id)
                .join(Episode, Episode.id == DownloadJob.episode_id)
                .where(Episode.feed_id == feed.id)
                .where(DownloadJob.source != JobSource.auto)
            )
        ).scalars()
    )

    return queued | starred | requested


async def apply_auto_download_window(session: AsyncSession, feed: Feed) -> None:
    """Bring a feed's downloads in line with its auto-download setting.

    The setting describes a target, not a floor: "keep the 3 newest" means three, so this
    both fetches what is missing and removes what has fallen out of the window. Without the
    removal half, lowering the number -- or setting it to 0 to reclaim space -- would
    silently do nothing, and every new episode would grow the directory forever.

    Runs on every refresh, not only when the setting changes, so the window stays true as
    new episodes push old ones out of it.
    """
    app_settings = await get_app_settings(session)
    count = effective_auto_download_count(feed, app_settings)

    window = await _window_episode_ids(session, feed, count)
    window_ids = set(window)

    mode, _ = effective_retention(feed, app_settings)
    if mode is not RetentionMode.never:
        # "Keep forever" is an explicit instruction not to delete, and it wins. A feed set
        # that way is bounded by the global disk ceiling instead.
        protected = await _protected_episode_ids(session, feed)

        stale = (
            await session.execute(
                select(Episode)
                .options(*without_large_text())
                .where(Episode.feed_id == feed.id)
                .where(Episode.local_path.is_not(None))
                .where(Episode.id.not_in(window_ids) if window_ids else true())
            )
        ).scalars().all()

        for episode in stale:
            if episode.id in protected:
                continue
            if await purge_episode(session, episode, reason="window"):
                log.info(
                    "auto-download trimmed episode %s from feed %s (outside newest %s)",
                    episode.id,
                    feed.id,
                    count,
                )

    if count <= 0:
        return

    for episode in (
        await session.execute(
            select(Episode)
            .options(*without_large_text())
            .where(Episode.id.in_(window_ids))
            .where(Episode.local_path.is_(None))
        )
    ).scalars():
        await enqueue_download(session, episode, JobSource.auto)


async def refresh_feed(session: AsyncSession, feed: Feed, *, user_agent: str) -> RefreshOutcome:
    outcome = RefreshOutcome()
    now = datetime.now(UTC)

    # Fetching and storing fail together. Storing used to sit outside this block, so a
    # feed whose numbers did not fit their columns failed at the flush, after the fetch
    # had succeeded: nothing recorded the failure, nothing backed off, and the scheduler
    # tried the same feed again on its next pass, for ever.
    try:
        async with asyncio.timeout(get_settings().fetch_deadline_seconds):
            result = await fetch_feed(
                feed.feed_url,
                user_agent=user_agent,
                etag=feed.etag,
                last_modified=feed.last_modified,
            )
        await _apply_result(session, feed, result, outcome, now=now)
    except Exception as exc:  # noqa: BLE001 - any transport, parse or storage failure backs the feed off
        await session.rollback()
        await session.refresh(feed)
        feed.fetch_error = f"{type(exc).__name__}: {exc}"[:1000]
        feed.fetch_error_count += 1
        feed.last_fetched_at = now
        outcome.error = feed.fetch_error
        await session.commit()
        feed_refresh_total.labels(result="error").inc()
        log.warning("feed %s refresh failed: %s", feed.id, outcome.error)
        return outcome

    if feed.image_url:
        await ensure_feed_artwork(session, feed, user_agent=user_agent)

    return outcome


async def _apply_result(
    session: AsyncSession, feed: Feed, result: FetchResult, outcome: RefreshOutcome, *, now: datetime
) -> None:
    """Store what a successful fetch returned. Commits."""
    feed.last_fetched_at = now
    feed.fetch_error = None
    feed.fetch_error_count = 0

    if result.not_modified:
        outcome.not_modified = True
        if result.final_url:
            feed.resolved_url = result.final_url
        # Auto-download still runs on an unchanged feed. The trigger for pre-downloading is
        # the setting, not new content: a feed the user just opted in to would otherwise
        # wait for its next episode before anything landed on disk.
        await apply_auto_download_window(session, feed)
        await session.commit()
        feed_refresh_total.labels(result="not_modified").inc()
        return

    if result.etag:
        feed.etag = result.etag
    if result.last_modified:
        feed.last_modified = result.last_modified
    if result.final_url:
        # Recorded on every refresh, so a feed that moves hosts is recognised as the same
        # subscription the next time it is looked up.
        feed.resolved_url = result.final_url

    parsed = result.parsed
    if parsed is not None:
        for attr, value in (
            ("title", parsed.title),
            ("author", parsed.author),
            ("description", parsed.description),
            ("link", parsed.link),
            ("language", parsed.language),
            ("image_url", parsed.image_url),
            ("explicit", parsed.explicit),
        ):
            if value is not None:
                setattr(feed, attr, value)

        existing = {
            episode.guid: episode
            for episode in (
                await session.execute(
                    select(Episode)
                    .options(*without_large_text())
                    .where(Episode.feed_id == feed.id)
                )
            ).scalars()
        }

        # A single feed document can carry the same GUID twice. Keep the first render and
        # ignore the rest, so one refresh cannot insert a duplicate and break the upsert.
        seen_this_pass: set[str] = set()

        # Insert oldest-first so ids ascend with publication date.
        #
        # Every episode of a newly subscribed feed gets the same first_seen_at, because
        # they genuinely were all first seen in the same pass. Listings therefore fall
        # through to the id tiebreak within that batch -- and feeds are published
        # newest-first, so inserting in document order would number the newest episode
        # lowest and stand the backlog on its head. Ordering the insert fixes the tiebreak
        # at the source and keeps the listing cursor a simple (first_seen_at, id) pair.
        in_publication_order = sorted(
            parsed.episodes,
            key=lambda item: item.published_at or datetime.min.replace(tzinfo=UTC),
        )

        for parsed_episode in in_publication_order:
            if parsed_episode.guid in seen_this_pass:
                continue
            seen_this_pass.add(parsed_episode.guid)

            episode = existing.get(parsed_episode.guid)
            if episode is not None and episode.local_path is not None:
                _note_replaced_audio(episode, parsed_episode)

            if episode is None:
                episode = Episode(feed_id=feed.id, guid=parsed_episode.guid, first_seen_at=now)
                _apply_parsed_episode(episode, parsed_episode)
                session.add(episode)
                existing[parsed_episode.guid] = episode
                outcome.new_episodes += 1
            elif _apply_parsed_episode(episode, parsed_episode):
                outcome.updated_episodes += 1

        await session.flush()
        await apply_auto_download_window(session, feed)

    await session.commit()

    if outcome.new_episodes:
        episodes_discovered_total.inc(outcome.new_episodes)
    feed_refresh_total.labels(result="success").inc()


def _feed_jitter_seconds(feed_id: int, interval_seconds: int) -> int:
    """Deterministic per-feed offset so all feeds do not fire on the same tick."""
    return (feed_id * 2654435761) % max(interval_seconds, 1)


def _is_due(feed: Feed, interval_seconds: int, now: datetime) -> bool:
    if feed.last_fetched_at is None:
        return True
    # last_fetched_at records the last *attempt*; a failing feed backs off exponentially
    # rather than hammering a host that is down.
    #
    # The first failure does not back off at all. Backoff exists for a host that is
    # genuinely unwell, and one failure is not evidence of that -- publishers serve the odd
    # truncated body, and doubling the interval for it means the show page carries a red
    # "last refresh failed" banner for two hours over a fault that lasted milliseconds.
    # Two consecutive failures is a pattern, and that is where the doubling starts.
    backoff = 2 ** min(max(0, feed.fetch_error_count - 1), MAX_BACKOFF_DOUBLINGS)
    due_after = interval_seconds * backoff + _feed_jitter_seconds(feed.id, interval_seconds)
    last = feed.last_fetched_at
    if last.tzinfo is None:
        last = last.replace(tzinfo=UTC)
    return now >= last + timedelta(seconds=due_after)


class PassResult:
    """What one pass over the feeds found."""

    __slots__ = ("checked", "new_episodes", "failed")

    def __init__(self) -> None:
        self.checked = 0
        self.new_episodes = 0
        self.failed = 0


class PassProgress:
    """How far the pass in hand has got, for whoever is waiting on it.

    A check of every show takes as long as its slowest publisher, and a spinner that
    says nothing for half a minute reads as a server that has hung. This is what lets a
    client say "12 of 34" instead.
    """

    __slots__ = ("running", "total", "done", "new_episodes")

    def __init__(self) -> None:
        self.running = False
        self.total = 0
        self.done = 0
        self.new_episodes = 0


progress = PassProgress()


# One pass at a time. A check asked for by hand may land on top of the scheduled one, and
# two fetches of the same feed both find the same episode new: one of them then fails on
# the uniqueness of (feed, guid) and the feed is marked as broken for a fault that was ours.
_pass_lock = asyncio.Lock()

# A feed fetched this recently is not fetched again by a check asked for by hand. Pulling
# to refresh twice in a row should not be two requests to every publisher.
MANUAL_REFRESH_FLOOR = timedelta(seconds=60)


def _fetched_within(feed: Feed, window: timedelta, now: datetime) -> bool:
    last = feed.last_fetched_at
    if last is None:
        return False
    if last.tzinfo is None:
        last = last.replace(tzinfo=UTC)
    return now < last + window


async def refresh_due_feeds() -> int:
    """One pass over every active feed that is due. Returns how many were refreshed."""
    return (await _refresh_pass(everything=False)).checked


async def refresh_all_feeds() -> PassResult:
    """Check every active feed now, because someone asked.

    Neither the interval nor a failing feed's backoff applies: waiting for those is what
    the person asking is trying not to do. Only a feed fetched within the last minute is
    left alone.
    """
    return await _refresh_pass(everything=True)


async def _refresh_pass(*, everything: bool) -> PassResult:
    async with _pass_lock:
        return await _refresh_pass_locked(everything=everything)


async def _refresh_pass_locked(*, everything: bool) -> PassResult:
    sessionmaker = get_sessionmaker()
    async with sessionmaker() as session:
        app_settings = await get_app_settings(session)
        interval_seconds = app_settings.refresh_interval_minutes * 60
        user_agent = app_settings.user_agent
        feeds = (
            await session.execute(select(Feed).where(Feed.active.is_(True)))
        ).scalars().all()
        now = datetime.now(UTC)
        if everything:
            due = [f for f in feeds if not _fetched_within(f, MANUAL_REFRESH_FLOOR, now)]
        else:
            due = [feed for feed in feeds if _is_due(feed, interval_seconds, now)]

    # A few at a time rather than one after another. The pass used to be the *sum* of
    # every feed's fetch time, so one publisher answering slowly -- thirty seconds to a
    # timeout, sixty with the retry -- held every feed behind it, and the notification for
    # the whole pass waited on the slowest host in it. Four is enough to hide a slow
    # host and few enough to leave the connection pool to the requests.
    gate = asyncio.Semaphore(REFRESH_CONCURRENCY)

    async def one(feed_id: int) -> tuple[str, int, bool, bool] | None:
        new_episodes = 0
        try:
            async with gate, sessionmaker() as session:
                fresh = await session.get(Feed, feed_id)
                if fresh is None:
                    return None
                outcome = await refresh_feed(session, fresh, user_agent=user_agent)
                new_episodes = outcome.new_episodes
                return (
                    fresh.title or fresh.feed_url,
                    outcome.new_episodes,
                    fresh.notify,
                    outcome.error is not None,
                )
        finally:
            # Counted however it ended: a feed that failed has still been dealt with.
            progress.done += 1
            progress.new_episodes += new_episodes

    progress.total, progress.done, progress.new_episodes = len(due), 0, 0
    progress.running = True
    try:
        results = await asyncio.gather(
            *(one(feed.id) for feed in due), return_exceptions=True
        )
    finally:
        progress.running = False

    found = PassResult()
    arrivals: list[tuple[str, int]] = []
    for feed, result in zip(due, results):
        if isinstance(result, BaseException):
            # refresh_feed already turns fetch and parse failures into feed.fetch_error;
            # what reaches here is a database error, and one feed's must not lose the
            # pass's notification for the others.
            log.error("refresh of feed %s failed", feed.id, exc_info=result)
            found.failed += 1
            continue
        if result is None:
            continue
        title, new_episodes, notify, failed = result
        found.checked += 1
        found.new_episodes += new_episodes
        found.failed += failed
        if new_episodes and notify:
            arrivals.append((title, new_episodes))

    if arrivals:
        async with sessionmaker() as session:
            await _notify_new_episodes(session, arrivals, user_agent=user_agent)
    return found


async def _notify_new_episodes(
    session: AsyncSession, arrivals: list[tuple[str, int]], *, user_agent: str
) -> None:
    """One notification for the whole pass, not one per show.

    A pass that refreshes twelve feeds at the top of the hour would otherwise fire twelve
    notifications at once, which is how a useful signal becomes something you turn off.

    Failures here are swallowed deliberately: a push service being unreachable is not a
    reason for a refresh to be recorded as failed, and the episodes are already saved.
    """
    total = sum(count for _, count in arrivals)
    shows = [title for title, _ in arrivals]
    if len(shows) == 1:
        body = shows[0]
    elif len(shows) <= 3:
        body = ", ".join(shows)
    else:
        body = f"{', '.join(shows[:3])} and {len(shows) - 3} more"

    payload = {
        "title": f"{total} new episode{'' if total == 1 else 's'}",
        "body": body,
        "url": "/inbox",
    }

    try:
        users = (await session.execute(select(User))).scalars().all()
        for user in users:
            # The badge is per-user and cumulative, where the message is about this pass:
            # two arrivals now, on top of five never looked at, is a badge of seven and a
            # notification that says two. Carried in the push because a closed app has no
            # other way to learn the number -- there is no background execution to poll
            # from, so whatever the last push said is what the icon shows until it is
            # opened.
            badge = await unseen_episode_count(session, user.id)
            await push.send_to_all(
                session, user.id, {**payload, "badge": badge}, user_agent=user_agent
            )
            # And the phones, which do not speak Web Push. Same message, same badge,
            # different road: through the shared relay rather than a browser's push service.
            await notify_apns_devices(
                session, user.id, payload, badge=badge, user_agent=user_agent
            )
    except Exception:  # noqa: BLE001 - notification is not worth failing a refresh over
        log.exception("could not send new-episode notifications")


async def notify_apns_devices(
    session: AsyncSession,
    user_id: int,
    payload: dict,
    *,
    badge: int,
    user_agent: str,
) -> None:
    """Send to this user's iPhones through the relay.

    A device the relay has refused continuously for FORGET_DEVICE_AFTER is forgotten, the
    way a dead Web Push subscription is: an uninstalled app or a revoked token will never
    work again, and keeping the row means failing on it every refresh for ever. Not on the
    first refusal, though -- the relay answers a dead token and an APNs outage alike, and
    forgetting the phone over a bad hour at Apple's end would lose every notification
    until the app was next opened.
    """
    if not pushrelay.configured():
        # Said out loud. A silent return here is indistinguishable from a successful send,
        # which is how "the test only reached the browser" becomes a mystery instead of a
        # missing environment variable.
        log.info(
            "push relay is not configured; %s has no way to notify an iPhone", __name__
        )
        return

    devices = (
        await session.execute(select(ApnsDevice).where(ApnsDevice.user_id == user_id))
    ).scalars().all()
    if not devices:
        log.info("no iPhone is registered for user %s", user_id)
        return

    log.info("notifying %s registered device(s) through the relay", len(devices))

    now = datetime.now(UTC)
    dead: list[ApnsDevice] = []
    for device in devices:
        accepted = await pushrelay.send(
            device_token=device.device_token,
            bundle_id=device.bundle_id,
            title=payload["title"],
            body=payload["body"],
            badge=badge,
            sandbox=device.sandbox,
            user_agent=user_agent,
        )
        if accepted:
            device.last_used_at = now
            device.failing_since = None
            continue

        if device.failing_since is None:
            device.failing_since = now
            continue
        failing_since = device.failing_since
        if failing_since.tzinfo is None:
            failing_since = failing_since.replace(tzinfo=UTC)
        if now - failing_since >= FORGET_DEVICE_AFTER:
            dead.append(device)

    for device in dead:
        log.info(
            "forgetting a device the relay has refused since %s", device.failing_since
        )
        await session.delete(device)
    await session.commit()


async def refresh_loop(stop: asyncio.Event, tick_seconds: int = 60) -> None:
    while not stop.is_set():
        try:
            await refresh_due_feeds()
        except Exception:  # noqa: BLE001 - a bad pass must not kill the loop
            log.exception("refresh pass failed")
        try:
            await asyncio.wait_for(stop.wait(), timeout=tick_seconds)
        except TimeoutError:
            pass
