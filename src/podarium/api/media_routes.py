"""Audio streaming and artwork.

Both endpoints exist so that a client never has to touch a publisher host. Full
``Range``/``206``/``Accept-Ranges`` support is not optional here: AVPlayer on iOS seeks by
issuing byte-range requests, and a server that answers them with 200 breaks scrubbing.
"""

from __future__ import annotations

import re
import time
from email.utils import formatdate
from pathlib import Path

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from fastapi.responses import FileResponse, StreamingResponse
from sqlalchemy.ext.asyncio import AsyncSession

from podarium.auth import current_user
from podarium.clients.http import build_client
from podarium.db import get_session
from podarium.jobs.artwork import (
    artwork_by_hash,
    ensure_episode_artwork,
    ensure_feed_artwork,
    served_image_type,
)
from podarium.models import ArtworkCache, Episode, Feed, User
from podarium.services import get_app_settings
from podarium.streaming import (
    VERSION_PARAM,
    copy_for_token,
    preferred_copy,
    safe_audio_type,
)

router = APIRouter(prefix="/api", tags=["media"])

_RANGE_RE = re.compile(r"^bytes=(\d*)-(\d*)$")
CHUNK_SIZE = 256 * 1024


def parse_range(header: str | None, size: int) -> tuple[int, int] | None:
    """Return an inclusive (start, end) for a single-range request, or None for the whole file.

    None also covers a range that falls outside the file: see the note at that branch for
    why it is answered with the whole entity rather than a 416. A malformed one -- a suffix
    range of zero bytes -- is still a 416, because there is no sane entity to hand back.
    """
    if not header:
        return None
    match = _RANGE_RE.match(header.strip())
    if not match:
        return None

    raw_start, raw_end = match.groups()
    if not raw_start and not raw_end:
        return None

    if not raw_start:
        # "bytes=-500" means the final 500 bytes.
        length = int(raw_end)
        if length <= 0:
            raise HTTPException(status.HTTP_416_RANGE_NOT_SATISFIABLE, detail="Invalid range")
        start = max(0, size - length)
        end = size - 1
    else:
        start = int(raw_start)
        end = int(raw_end) if raw_end else size - 1

    if start >= size or start > end:
        # Deliberately not a 416.
        #
        # 416 is the correct answer and it is the wrong thing to send. A client asking for
        # a byte past the end is a client working from a length that no longer holds --
        # the file behind this episode was replaced by its trimmed copy. Observed on iOS:
        # a 416 is not read as "re-read the length", it is retried immediately, sixty-three
        # bytes further on, over and over, while playback sits still.
        #
        # RFC 9110 lets a server ignore a Range it does not wish to honour. Ignoring it
        # hands back the whole current file, which is a length the client can believe, and
        # it recovers on its own.
        return None
    return start, min(end, size - 1)


def _iter_file(path: Path, start: int, end: int):
    remaining = end - start + 1
    with path.open("rb") as handle:
        handle.seek(start)
        while remaining > 0:
            chunk = handle.read(min(CHUNK_SIZE, remaining))
            if not chunk:
                break
            remaining -= len(chunk)
            yield chunk


def _validators(path: Path) -> tuple[str, str, int]:
    """An entity tag, a last-modified date, and the size of a file on disk.

    The tag is derived from size and mtime rather than a hash of the contents: these files
    run to hundreds of megabytes, and it exists so a cache can revalidate, not so anything
    here can compare it.
    """
    stat = path.stat()
    return (
        f'"{stat.st_mtime_ns:x}-{stat.st_size:x}"',
        formatdate(stat.st_mtime, usegmt=True),
        stat.st_size,
    )


def _serve_local(path: Path, request: Request, media_type: str) -> Response:
    etag, last_modified, size = _validators(path)
    # Validators on the 206s as well as the 200s, which is what RFC 9110 asks for and what
    # lets a cache revalidate a partial response instead of refetching it.
    headers = {
        "Accept-Ranges": "bytes",
        "ETag": etag,
        "Last-Modified": last_modified,
    }

    byte_range = parse_range(request.headers.get("range"), size)

    if byte_range is None:
        return FileResponse(
            path,
            media_type=media_type,
            headers={**headers, "Content-Length": str(size)},
        )

    start, end = byte_range
    return StreamingResponse(
        _iter_file(path, start, end),
        status_code=status.HTTP_206_PARTIAL_CONTENT,
        media_type=media_type,
        headers={
            **headers,
            "Content-Range": f"bytes {start}-{end}/{size}",
            "Content-Length": str(end - start + 1),
        },
    )


# Where an enclosure's address led the last time it was followed, and until when that is
# worth believing.
#
# An enclosure address is rarely the file's. It is a chain of measurement hosts, each
# answering with a redirect to the next, and a player does not ask for an episode once: it
# asks for two bytes, then the file, then again from wherever a seek lands. Following the
# chain for every one of those put the slowest host in it in front of each request -- one
# that took six seconds to say "302" made an episode take most of a minute to start, and
# one that timed out now and then made it not start at all. The chain is followed once
# and the file's own address is used for the requests that come after.
#
# Short-lived, because the address at the end is often signed and expires, and small,
# because it is only worth having for what is being listened to now.
RESOLVED_FOR_SECONDS = 600
RESOLVED_LIMIT = 64
_resolved: dict[str, tuple[str, float]] = {}


def _resolved_address(enclosure_url: str) -> str | None:
    held = _resolved.get(enclosure_url)
    if held is None:
        return None
    if held[1] < time.monotonic():
        del _resolved[enclosure_url]
        return None
    return held[0]


def _remember_address(enclosure_url: str, final_url: str) -> None:
    if final_url == enclosure_url:
        return
    while len(_resolved) >= RESOLVED_LIMIT:
        del _resolved[next(iter(_resolved))]
    _resolved[enclosure_url] = (final_url, time.monotonic() + RESOLVED_FOR_SECONDS)


async def _open_origin(
    client: httpx.AsyncClient, url: str, headers: dict[str, str]
) -> httpx.Response | None:
    """Start a streamed request, or None if it could not be had from this address."""
    try:
        upstream = await client.send(client.build_request("GET", url, headers=headers), stream=True)
    except httpx.HTTPError:
        return None
    # 416 is an answer about the range that was asked for, not about the address.
    if upstream.status_code >= 400 and upstream.status_code != 416:
        await upstream.aclose()
        return None
    return upstream


async def _proxy_origin(episode: Episode, request: Request, user_agent: str) -> Response:
    """Stream an undownloaded episode through this server.

    The client still never contacts the publisher. Nothing is written to disk here on
    purpose: audio lands on disk when an episode is queued or explicitly requested, and
    silently caching every scrub would undo that.
    """
    headers = {}
    if range_header := request.headers.get("range"):
        headers["Range"] = range_header

    client = build_client(user_agent)
    upstream = None
    # The remembered address first. It goes through the same client as any other, so the
    # private-address guard applies to it exactly as it did when it was first reached.
    if known := _resolved_address(episode.enclosure_url):
        upstream = await _open_origin(client, known, headers)
        if upstream is None:
            # Expired, or moved: forget it and ask from the top, as if it were never held.
            _resolved.pop(episode.enclosure_url, None)

    if upstream is None:
        try:
            upstream = await client.send(
                client.build_request("GET", episode.enclosure_url, headers=headers), stream=True
            )
        except httpx.HTTPError as exc:
            await client.aclose()
            raise HTTPException(
                status.HTTP_502_BAD_GATEWAY,
                detail=f"Upstream fetch failed: {type(exc).__name__} {exc}".rstrip(),
            ) from exc
        if upstream.status_code < 400:
            _remember_address(episode.enclosure_url, str(upstream.url))

    if upstream.status_code >= 400:
        await upstream.aclose()
        await client.aclose()
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, detail=f"Upstream returned {upstream.status_code}")

    async def body():
        try:
            async for chunk in upstream.aiter_bytes(chunk_size=CHUNK_SIZE):
                yield chunk
        finally:
            await upstream.aclose()
            await client.aclose()

    # Keys are normalised to lower case before setdefault: a plain dict would otherwise
    # treat "accept-ranges" and "Accept-Ranges" as two headers and emit both.
    #
    # Content-Type is deliberately not passed through. It is the publisher's to set, and
    # this response is on our origin: see safe_audio_type.
    passthrough = {"content-length", "content-range", "accept-ranges"}
    response_headers = {
        k.lower(): v for k, v in upstream.headers.items() if k.lower() in passthrough
    }
    response_headers.setdefault("accept-ranges", "bytes")

    return StreamingResponse(
        body(),
        status_code=upstream.status_code,
        headers=response_headers,
        media_type=safe_audio_type(upstream.headers.get("content-type")),
    )


@router.head("/stream/{episode_id}", include_in_schema=False)
@router.get("/stream/{episode_id}")
async def stream_episode(
    episode_id: int,
    request: Request,
    _: User = Depends(current_user),
    session: AsyncSession = Depends(get_session),
) -> Response:
    episode = await session.get(Episode, episode_id)
    if episode is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, detail="Episode not found")

    # The URL names which copy it wants, so that the bytes behind a given URL never
    # change: see podarium.streaming. An unrecognised or absent token takes whichever
    # copy is preferred now.
    chosen = copy_for_token(episode, request.query_params.get(VERSION_PARAM))
    if chosen is None:
        preferred = preferred_copy(episode)
        chosen = (preferred[0], preferred[1]) if preferred else None
    if chosen is not None:
        return _serve_local(chosen[0], request, chosen[1])

    if not episode.enclosure_url:
        raise HTTPException(status.HTTP_404_NOT_FOUND, detail="Episode has no audio")

    app_settings = await get_app_settings(session)
    return await _proxy_origin(episode, request, app_settings.user_agent)


def _artwork_response(
    entry: ArtworkCache | None, request: Request, *, immutable: bool = False
) -> Response:
    """Shared cache handling for every artwork route.

    Two policies, chosen by how the image is addressed. /api/images/feed/2 is addressed by
    *object*: the mapping can change when a publisher swaps cover art, so it carries an
    ETag keyed to the source URL's hash and revalidates hourly -- new art means a new hash
    means a refetch, at worst an hour late. /api/images/cache/{hash} is addressed by
    *content*: a given hash serves one image forever, so it is marked immutable and the
    browser never asks again. Artwork dominates this app's request count -- a library page
    is one JSON fetch and a tile's worth of images -- so the difference is most of the
    requests a phone makes.

    "private" because these endpoints are behind auth and must not sit in a shared proxy.
    """
    if entry is None or not entry.local_path or not Path(entry.local_path).exists():
        raise HTTPException(status.HTTP_404_NOT_FOUND, detail="No artwork available")

    # The file's own validators are in the tag, so new bytes behind the same address --
    # a cover replaced by the publisher and refetched here -- are new to the browser too.
    file_tag, _, _ = _validators(Path(entry.local_path))
    etag = f'"{entry.url_hash}-{file_tag.strip(chr(34))}"'
    policy = (
        "private, max-age=31536000, immutable"
        if immutable
        else "private, max-age=3600, must-revalidate"
    )
    cache_headers = {"ETag": etag, "Cache-Control": policy}

    if request.headers.get("if-none-match") == etag:
        return Response(status_code=status.HTTP_304_NOT_MODIFIED, headers=cache_headers)

    return FileResponse(
        entry.local_path,
        media_type=served_image_type(entry),
        headers=cache_headers,
    )


@router.get("/images/cache/{url_hash}")
async def get_cached_image(
    url_hash: str,
    request: Request,
    _: User = Depends(current_user),
    session: AsyncSession = Depends(get_session),
) -> Response:
    """Artwork for a show that is not subscribed -- search results, mainly.

    Search would otherwise be the one place the browser still talks to publisher CDNs, and
    it is the worst place for it: you scroll past dozens of shows you never subscribe to,
    handing your IP to each of their hosts. The hash is minted by the server when it
    returns the results, so this cannot be pointed at an arbitrary address.
    """
    if len(url_hash) != 64 or not all(c in "0123456789abcdef" for c in url_hash):
        raise HTTPException(status.HTTP_404_NOT_FOUND, detail="Unknown image")

    app_settings = await get_app_settings(session)
    entry = await artwork_by_hash(session, url_hash, user_agent=app_settings.user_agent)
    return _artwork_response(entry, request, immutable=True)


@router.get("/images/{kind}/{object_id}")
async def get_image(
    kind: str,
    object_id: int,
    request: Request,
    _: User = Depends(current_user),
    session: AsyncSession = Depends(get_session),
) -> Response:
    if kind not in {"feed", "episode"}:
        raise HTTPException(status.HTTP_404_NOT_FOUND, detail="Unknown image kind")

    app_settings = await get_app_settings(session)

    if kind == "feed":
        feed = await session.get(Feed, object_id)
        if feed is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, detail="Feed not found")
        entry = await ensure_feed_artwork(session, feed, user_agent=app_settings.user_agent)
    else:
        episode = await session.get(Episode, object_id)
        if episode is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, detail="Episode not found")
        entry = await ensure_episode_artwork(session, episode, user_agent=app_settings.user_agent)
        if entry is None or not entry.local_path:
            # Episodes usually inherit the show's artwork rather than carrying their own.
            feed = await session.get(Feed, episode.feed_id)
            if feed is not None:
                entry = await ensure_feed_artwork(session, feed, user_agent=app_settings.user_agent)

    return _artwork_response(entry, request)
