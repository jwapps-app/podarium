"""An enclosure's chain of redirects is followed once, not for every range a player asks for."""

import httpx
import pytest
import respx

from podarium.api import media_routes
from podarium.auth import current_user
from podarium.main import app
from podarium.models import Episode, Feed

TRACKED = "https://tracker.example/123/cdn.example/show/ep1.mp3"
FILE = "https://cdn.example/show/ep1.mp3"


@pytest.fixture(autouse=True)
def _nothing_remembered():
    media_routes._resolved.clear()
    yield
    media_routes._resolved.clear()


@pytest.fixture
async def client(user):
    app.dependency_overrides[current_user] = lambda: user
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as c:
        yield c
    app.dependency_overrides.clear()


@pytest.fixture
async def episode(session):
    feed = Feed(feed_url="https://publisher.example/feed.xml", title="Show")
    session.add(feed)
    await session.flush()
    row = Episode(feed_id=feed.id, guid="ep-1", title="One", enclosure_url=TRACKED)
    session.add(row)
    await session.commit()
    await session.refresh(row)
    return row


def _audio(request: httpx.Request) -> httpx.Response:
    return httpx.Response(
        206,
        content=b"ab",
        headers={"Content-Range": "bytes 0-1/100", "Content-Type": "audio/mpeg"},
    )


@respx.mock
async def test_the_second_request_goes_straight_to_the_file(client, episode):
    tracker = respx.get(TRACKED).mock(return_value=httpx.Response(302, headers={"Location": FILE}))
    file = respx.get(FILE).mock(side_effect=_audio)

    for _ in range(3):
        response = await client.get(f"/api/stream/{episode.id}", headers={"Range": "bytes=0-1"})
        assert response.status_code == 206
        assert response.content == b"ab"

    assert tracker.call_count == 1
    assert file.call_count == 3


@respx.mock
async def test_a_remembered_address_that_stops_working_is_asked_for_again(client, episode):
    """A signed address expires. That costs one more trip through the chain, not the episode."""
    moved = "https://cdn2.example/show/ep1.mp3"
    tracker = respx.get(TRACKED)
    tracker.side_effect = [
        httpx.Response(302, headers={"Location": FILE}),
        httpx.Response(302, headers={"Location": moved}),
    ]
    file = respx.get(FILE)
    file.side_effect = [_audio, httpx.Response(403)]
    respx.get(moved).mock(side_effect=_audio)

    assert (await client.get(f"/api/stream/{episode.id}")).status_code == 206
    assert (await client.get(f"/api/stream/{episode.id}")).status_code == 206

    assert tracker.call_count == 2
    assert media_routes._resolved[TRACKED][0] == moved


@respx.mock
async def test_a_remembered_address_is_not_kept_for_ever(client, episode, monkeypatch):
    tracker = respx.get(TRACKED).mock(return_value=httpx.Response(302, headers={"Location": FILE}))
    respx.get(FILE).mock(side_effect=_audio)

    await client.get(f"/api/stream/{episode.id}")
    now = media_routes.time.monotonic()
    monkeypatch.setattr(
        media_routes.time, "monotonic", lambda: now + media_routes.RESOLVED_FOR_SECONDS + 1
    )
    await client.get(f"/api/stream/{episode.id}")

    assert tracker.call_count == 2


@respx.mock
async def test_an_address_that_does_not_redirect_is_not_remembered(client, episode, session):
    episode.enclosure_url = FILE
    await session.commit()
    respx.get(FILE).mock(side_effect=_audio)

    await client.get(f"/api/stream/{episode.id}")

    assert media_routes._resolved == {}


@respx.mock
async def test_a_failed_chain_is_not_remembered(client, episode):
    respx.get(TRACKED).mock(return_value=httpx.Response(302, headers={"Location": FILE}))
    respx.get(FILE).mock(return_value=httpx.Response(404))

    assert (await client.get(f"/api/stream/{episode.id}")).status_code == 502
    assert media_routes._resolved == {}
