from datetime import UTC, datetime, timedelta
from typing import Literal

from pydantic import BaseModel
from fastapi import APIRouter, Depends, HTTPException, Query, Response, status
from sqlalchemy import func, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from podarium import timeline
from podarium.auth import current_user
from podarium.chapters import ensure_chapters
from podarium.cursor import InvalidCursor, decode_cursor, encode_cursor
from podarium.db import get_session
from podarium.jobs.retention import purge_episode
from podarium.models import Episode, EpisodeState, Feed, JobSource, User
from podarium.schemas import (
    ChapterOut,
    ChaptersOut,
    EpisodeListOut,
    EpisodeOut,
    EpisodeStateUpdate,
    TranscriptOut,
    episode_out,
)
from podarium.services import (
    drop_from_queue,
    enqueue_download,
    get_app_settings,
    without_large_text,
)
from podarium.transcripts import ensure_transcript

router = APIRouter(prefix="/api/episodes", tags=["episodes"])


# How far behind a write may be before it is treated as overtaken rather than concurrent.
#
# Devices do not agree on the time to the second, and a phone running a little slow would
# otherwise have perfectly ordinary writes declined the moment anything else touched the
# same episode. The case worth catching is an offline flush that is hours old, so the
# tolerance can be generous: inside a minute, arrival order decides, which is what happened
# before this existed and is fine for two devices one person is holding.
CONCURRENT_WRITE_TOLERANCE = timedelta(seconds=60)

# What counts as "in progress".
#
# Both ends need a floor or the list fills with things you have not really started and
# things you have effectively finished. Tapping play and stopping ten seconds in is not a
# commitment to an episode, and the last minute is credits -- neither is worth coming back
# to, and either would sit in the list forever because nothing else clears it.
IN_PROGRESS_MIN_ELAPSED = 60
IN_PROGRESS_MIN_REMAINING = 60


def _is_stale(changed_at: datetime | None, stored_at: datetime | None) -> bool:
    """Whether a write describes a moment that has already been overtaken.

    A write with no timestamp is taken as happening now, which keeps existing clients
    working unchanged. A timestamp in the future is clamped to now rather than trusted:
    a device with a fast clock would otherwise win every conflict it ever had.
    """
    if changed_at is None or stored_at is None:
        return False

    if changed_at.tzinfo is None:
        changed_at = changed_at.replace(tzinfo=UTC)
    if stored_at.tzinfo is None:
        stored_at = stored_at.replace(tzinfo=UTC)

    changed_at = min(changed_at, datetime.now(UTC))
    return changed_at < stored_at - CONCURRENT_WRITE_TOLERANCE


async def _get_episode_or_404(session: AsyncSession, episode_id: int) -> Episode:
    episode = await session.get(Episode, episode_id)
    if episode is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, detail="Episode not found")
    return episode


async def _get_or_create_state(
    session: AsyncSession, user_id: int, episode_id: int
) -> tuple[EpisodeState, bool]:
    """Return the state row and whether it already existed.

    The caller needs to know: a row that did not exist cannot be stale, so a first write
    always applies whatever timestamp it carries.
    """
    state = await session.get(EpisodeState, {"user_id": user_id, "episode_id": episode_id})
    if state is not None:
        return state, True
    # Two first writes at once -- a phone and a browser both starting the same episode --
    # used to collide on the primary key and fail one of them. The insert yields instead,
    # and whichever row is there is the one both continue with.
    await session.execute(
        pg_insert(EpisodeState)
        .values(user_id=user_id, episode_id=episode_id)
        .on_conflict_do_nothing(index_elements=[EpisodeState.user_id, EpisodeState.episode_id])
    )
    state = await session.get(
        EpisodeState, {"user_id": user_id, "episode_id": episode_id}, populate_existing=True
    )
    assert state is not None
    return state, False


@router.get("", response_model=EpisodeListOut)
async def list_episodes(
    feed_id: int | None = Query(default=None),
    unplayed: bool | None = Query(default=None),
    downloaded: bool | None = Query(default=None),
    starred: bool | None = Query(default=None),
    in_progress: bool | None = Query(default=None),
    q: str | None = Query(default=None, max_length=200),
    notes: bool = Query(default=True),
    since: datetime | None = Query(default=None),
    limit: int = Query(default=50, ge=1, le=200),
    cursor: str | None = Query(default=None),
    user: User = Depends(current_user),
    session: AsyncSession = Depends(get_session),
) -> EpisodeListOut:
    """Newest first by ``first_seen_at``.

    ``since`` and the sort both key off ``first_seen_at``, not ``published_at``: a
    publisher re-stamping pubDate across its back catalogue must not shuffle the inbox or
    make an archive look new.

    ``in_progress`` is the exception, and orders by when you last listened instead.

    ``q`` matches episode title, show title, description, and -- where one has been stored
    -- the transcript, so the library can be searched by what was said.

    ``notes=false`` omits ``description_html``. It is well over half the payload of a
    typical page and a list renders none of it until a row is expanded, at which point the
    client fetches the single episode. The default stays ``true`` so the existing contract
    -- and any client that renders notes straight from the list -- is unchanged.
    """
    state = aliased(EpisodeState)

    if in_progress:
        # Resume order, not catalogue order. A list of half-finished episodes sorted by
        # publication date puts the one you paused ten minutes ago below a fortnight-old
        # one, which is exactly backwards: the only useful order here is the order you left
        # them in. Falling back to updated_at covers rows the backfill could not date.
        sort_key = func.coalesce(state.last_played_at, state.updated_at).label("sort_key")
    else:
        # Chronological by publication, but never later than when this server first saw the
        # episode.
        #
        # Sorting on published_at alone would read naturally right up until a publisher
        # migrates hosts and re-stamps pubDate across its whole archive -- the case
        # first_seen_at exists for -- at which point hundreds of old episodes leap to the top
        # of the inbox. Sorting on first_seen_at alone avoids that but clumps by
        # subscription: a show added today lands its entire back catalogue above episodes
        # from shows added last week, whatever their real dates.
        #
        # Taking the earlier of the two gives the natural order in the normal case, because
        # publication precedes discovery, while capping a re-stamped episode at the moment we
        # first saw it so it cannot climb. "Is this new?" is unaffected -- that still compares
        # first_seen_at against the feed's last_seen_at.
        sort_key = func.least(
            func.coalesce(Episode.published_at, Episode.first_seen_at), Episode.first_seen_at
        ).label("sort_key")

    statement = (
        select(Episode, state, sort_key)
        .options(*without_large_text())
        .join(Feed, Feed.id == Episode.feed_id)
        .outerjoin(state, (state.episode_id == Episode.id) & (state.user_id == user.id))
        .order_by(sort_key.desc(), Episode.id.desc())
        .limit(limit + 1)
    )

    if feed_id is not None:
        statement = statement.where(Episode.feed_id == feed_id)

    # Unsubscribed shows drop out of the general browse, but not out of anything you asked
    # for specifically. A show requested by id, or an episode you starred, is an explicit
    # choice and is returned whatever the subscription state -- otherwise the library's
    # Unsubscribed section would lead to an empty page, and unsubscribing would silently
    # empty your starred list.
    if feed_id is None and starred is not True:
        statement = statement.where(Feed.active.is_(True))
    if unplayed is True:
        statement = statement.where((state.played.is_(None)) | (state.played.is_(False)))
    elif unplayed is False:
        statement = statement.where(state.played.is_(True))
    if downloaded is True:
        statement = statement.where(Episode.local_path.is_not(None))
    elif downloaded is False:
        statement = statement.where(Episode.local_path.is_(None))
    if starred is True:
        statement = statement.where(state.starred.is_(True))
    if in_progress is True:
        # Started, not finished, and far enough from either end to be worth resuming. An
        # episode with no duration in its feed cannot be checked against the far end, so it
        # is kept: better a stale row than silently dropping an episode you did start.
        statement = statement.where(
            (state.played.is_(None)) | (state.played.is_(False))
        ).where(state.position_seconds > IN_PROGRESS_MIN_ELAPSED).where(
            (Episode.duration_seconds.is_(None))
            | (Episode.duration_seconds - state.position_seconds > IN_PROGRESS_MIN_REMAINING)
        )
    if q and q.strip():
        # Title and show name carry the answer nearly always; the description is included
        # because a show that titles its episodes "#2545" puts every searchable word there.
        #
        # escape="\\" matters: a literal % or _ in the query would otherwise be a wildcard,
        # so searching for "50%" would match everything containing "50".
        needle = "%" + q.strip().replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
        matches = (
            Episode.title.ilike(needle, escape="\\")
            | Feed.title.ilike(needle, escape="\\")
            | Episode.description_html.ilike(needle, escape="\\")
        )

        # And what was actually said, where a transcript has been stored. Full text rather
        # than LIKE: transcripts run to hundreds of kilobytes each, and a LIKE across the
        # library would read every one of them. This matches the GIN index built in the
        # migration, so it is a lookup.
        #
        # plainto_tsquery, not to_tsquery: it takes what a person types, including
        # punctuation and stray operators, without raising on syntax the user did not know
        # they were writing.
        matches = matches | func.to_tsvector(
            "english", func.coalesce(Episode.transcript_text, "")
        ).bool_op("@@")(func.plainto_tsquery("english", q.strip()))

        statement = statement.where(matches)
    if since is not None:
        statement = statement.where(Episode.first_seen_at > since)
    if cursor:
        try:
            cursor_stamp, cursor_id = decode_cursor(cursor)
        except InvalidCursor as exc:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, detail="Invalid cursor") from exc
        # Keyed to the same expression the ordering uses, or paging would skip and repeat.
        statement = statement.where(
            (sort_key < cursor_stamp)
            | ((sort_key == cursor_stamp) & (Episode.id < cursor_id))
        )

    rows = (await session.execute(statement)).all()
    has_more = len(rows) > limit
    rows = rows[:limit]

    items = [episode_out(episode, episode_state) for episode, episode_state, _ in rows]
    if not notes:
        for item in items:
            item.description_html = None
    next_cursor = encode_cursor(rows[-1][2], rows[-1][0].id) if has_more and rows else None
    return EpisodeListOut(items=items, next_cursor=next_cursor)


@router.get("/{episode_id}", response_model=EpisodeOut)
async def get_episode(
    episode_id: int,
    user: User = Depends(current_user),
    session: AsyncSession = Depends(get_session),
) -> EpisodeOut:
    episode = await _get_episode_or_404(session, episode_id)
    state = await session.get(EpisodeState, {"user_id": user.id, "episode_id": episode_id})
    return episode_out(episode, state)


class PositionOut(BaseModel):
    position_seconds: int
    played: bool
    # The clock position_seconds is on: the copy the client named, or the served one.
    audio_version: str
    # When the stored position was made, by whichever device made it.
    changed_at: datetime | None


@router.get("/{episode_id}/position", response_model=PositionOut)
async def get_position(
    episode_id: int,
    v: Literal["o", "p"] | None = Query(default=None),
    user: User = Depends(current_user),
    session: AsyncSession = Depends(get_session),
) -> PositionOut:
    """Where this episode is now, on the clock of the copy the caller holds.

    What a player asks before it resumes. A player that has been sitting paused knows
    only where *it* stopped; another device may have carried the episode on since, and
    resuming from the old place then reports the old place as new and takes the other
    device's progress back with it. ``v`` names the copy the player holds, because a
    position on the trimmed clock is the wrong second in an original.
    """
    episode = await _get_episode_or_404(session, episode_id)
    state = await session.get(EpisodeState, {"user_id": user.id, "episode_id": episode_id})
    version = v or timeline.served_version(episode)
    if version == timeline.PROCESSED and not episode.processed_path:
        version = timeline.ORIGINAL
    return PositionOut(
        position_seconds=timeline.on_clock(episode, state.position_seconds, version) if state else 0,
        played=bool(state.played) if state else False,
        audio_version=version,
        changed_at=(state.changed_at or state.updated_at) if state else None,
    )


class ClockOut(BaseModel):
    # The clock the seconds are on: the copy the client named, or the served one.
    audio_version: str
    # One answer per second asked about, in the order asked. None where the publisher's
    # second is past the end of the episode, and so is not a moment in it at all.
    seconds: list[int | None]


# A page of show notes lists a dozen or two times. Far more than that is not show notes.
MAX_CLOCK_TIMES = 200


@router.get("/{episode_id}/clock", response_model=ClockOut)
async def get_clock(
    episode_id: int,
    at: list[int] = Query(default_factory=list, max_length=MAX_CLOCK_TIMES),
    v: Literal["o", "p"] | None = Query(default=None),
    _: User = Depends(current_user),
    session: AsyncSession = Depends(get_session),
) -> ClockOut:
    """Seconds on the publisher's clock, on the clock of the copy the caller holds.

    Show notes say "12:30" about the file the publisher made. On a trimmed copy that
    moment comes earlier, by however much silence was cut before it, and a player that
    jumped to the written second would land late. Chapters are translated the same way;
    these are the times a publisher wrote into the notes instead of marking as chapters.

    A second past the end of the episode comes back as None: "9:30" in notes that mean
    half past nine is not somewhere to jump to.
    """
    episode = await _get_episode_or_404(session, episode_id)
    version = v or timeline.served_version(episode)
    if version == timeline.PROCESSED and not episode.processed_path:
        version = timeline.ORIGINAL
    length = episode.source_duration_seconds or episode.duration_seconds
    return ClockOut(
        audio_version=version,
        seconds=[
            None
            if second < 0 or (length and second >= length)
            else timeline.on_clock(episode, second, version)
            for second in at
        ],
    )


@router.get("/{episode_id}/chapters", response_model=ChaptersOut)
async def get_chapters(
    episode_id: int,
    _: User = Depends(current_user),
    session: AsyncSession = Depends(get_session),
) -> ChaptersOut:
    """Chapters for an episode, fetched by the server and cached on first request.

    Returns an empty list rather than a 404 when a show publishes none, because "this show
    has no chapters" is the ordinary answer and not an error the client should handle.
    """
    episode = await _get_episode_or_404(session, episode_id)
    app_settings = await get_app_settings(session)
    chapters = await ensure_chapters(session, episode, user_agent=app_settings.user_agent)
    # Publisher chapters are on the original's clock; the player is on the served copy's.
    return ChaptersOut(
        chapters=[
            ChapterOut(
                start_seconds=float(timeline.outbound(episode, chapter.start_seconds) or 0),
                title=chapter.title,
                sponsor=chapter.sponsor,
            )
            for chapter in chapters
        ]
    )


@router.get("/{episode_id}/transcript", response_model=TranscriptOut)
async def get_transcript(
    episode_id: int,
    _: User = Depends(current_user),
    session: AsyncSession = Depends(get_session),
) -> TranscriptOut:
    """The episode's transcript, fetched by the server and cached on first request.

    Returns available=false rather than a 404 when a show publishes none, because that is
    the ordinary answer for most shows and not an error a client should handle.
    """
    episode = await _get_episode_or_404(session, episode_id)
    app_settings = await get_app_settings(session)
    text = await ensure_transcript(session, episode, user_agent=app_settings.user_agent)
    return TranscriptOut(available=text is not None, text=text)


@router.post("/{episode_id}/download", response_model=EpisodeOut, status_code=status.HTTP_202_ACCEPTED)
async def request_download(
    episode_id: int,
    user: User = Depends(current_user),
    session: AsyncSession = Depends(get_session),
) -> EpisodeOut:
    episode = await _get_episode_or_404(session, episode_id)
    if not episode.enclosure_url:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, detail="Episode has no audio enclosure")
    await enqueue_download(session, episode, JobSource.manual)
    await session.commit()
    state = await session.get(EpisodeState, {"user_id": user.id, "episode_id": episode_id})
    return episode_out(episode, state)


@router.delete("/{episode_id}/download", status_code=status.HTTP_204_NO_CONTENT)
async def delete_download(
    episode_id: int,
    _: User = Depends(current_user),
    session: AsyncSession = Depends(get_session),
) -> Response:
    """Purge the file, keep the row -- the same contract retention uses."""
    episode = await _get_episode_or_404(session, episode_id)
    await purge_episode(session, episode, reason="manual")
    await session.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.put("/{episode_id}/state", response_model=EpisodeOut)
async def update_state(
    episode_id: int,
    body: EpisodeStateUpdate,
    user: User = Depends(current_user),
    session: AsyncSession = Depends(get_session),
) -> EpisodeOut:
    episode = await _get_episode_or_404(session, episode_id)
    state, existed = await _get_or_create_state(session, user.id, episode_id)

    # Applied before the staleness check, deliberately.
    #
    # Every other field here is a claim about the present -- where you are, whether it is
    # played -- so an old one describes a moment that has been overtaken and is discarded.
    # This one is not a claim about now: it is a fact about audio that really played, and
    # it stays true however long it took to arrive from a device that was offline. Added
    # rather than assigned, so two devices that both played an episode both count.
    if body.listened_delta:
        # Added by the database, not read-add-write here: two reports landing together
        # both read the old total and one of them was lost.
        await session.execute(
            update(EpisodeState)
            .where(EpisodeState.user_id == user.id, EpisodeState.episode_id == episode_id)
            .values(listened_seconds=EpisodeState.listened_seconds + body.listened_delta)
            .execution_options(synchronize_session=False)
        )
        await session.refresh(state)

    # Judged against when the stored change was made, not when it arrived. See
    # EpisodeState.changed_at for the offline flush this distinguishes.
    if existed and _is_stale(body.changed_at, state.changed_at or state.updated_at):
        # Older than what is already stored, so it describes a moment that has since been
        # overtaken. Returning the current state rather than an error lets the client
        # correct its own copy from the reply instead of handling a failure path.
        await session.commit()
        await session.refresh(state)
        return episode_out(episode, state)

    if body.played is not None:
        # completed_at is what after_played retention measures from, so it is stamped on
        # the transition into played and cleared on the way back out.
        if body.played and not state.played:
            state.completed_at = datetime.now(UTC)
        elif not body.played:
            state.completed_at = None
        state.played = body.played

        # Finished, so it is no longer something to play next. Keyed off "played is now
        # true" rather than off the transition into it: an episode that was played once,
        # queued again and finished again is still finished, and leaving that one case
        # behind is the kind of exception nobody can predict from the outside. The queue
        # advancing to the following episode is a separate thing the player does; this is
        # what stops the one just heard from sitting there afterwards.
        if body.played:
            await drop_from_queue(session, user.id, [episode.id])
    if body.position_seconds is not None:
        # Stored on the original's clock, whichever copy it was heard on.
        state.position_seconds = timeline.inbound(episode, body.position_seconds, body.audio_version)
        # A position write is the one signal that means "was listening": the player sends
        # it while playing and again on pause. Stamped here rather than on any state write
        # so that starring or marking an old episode cannot pass for listening to it.
        state.last_played_at = datetime.now(UTC)
    if body.starred is not None:
        state.starred = body.starred

    # The moment this write describes. A write without one is happening now; one from the
    # future is clamped, as _is_stale clamps it, so a fast clock cannot post-date a row.
    claimed = body.changed_at
    if claimed is not None and claimed.tzinfo is None:
        claimed = claimed.replace(tzinfo=UTC)
    state.changed_at = min(claimed or datetime.now(UTC), datetime.now(UTC))

    await session.commit()
    await session.refresh(state)
    return episode_out(episode, state)
