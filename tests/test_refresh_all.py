"""Checking every show at once, by hand, rather than waiting for each one's turn."""

from datetime import UTC, datetime, timedelta

import httpx
import pytest
import respx

from podarium.auth import current_user
from podarium.main import app
from podarium.models import Episode, Feed
from sqlalchemy import func, select

FEED_XML = """<?xml version="1.0"?>
<rss version="2.0"><channel><title>Hourly News</title>
  <item><guid>ep-1</guid><title>Bulletin</title>
    <enclosure url="https://publisher.example/1.mp3" type="audio/mpeg" length="100"/>
  </item>
</channel></rss>"""

URL = "https://publisher.example/feed.xml"


@pytest.fixture
async def client(user):
    app.dependency_overrides[current_user] = lambda: user
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as c:
        yield c
    app.dependency_overrides.clear()


async def _feed(session, **fields) -> Feed:
    row = Feed(feed_url=URL, title="Hourly News", **fields)
    session.add(row)
    await session.commit()
    await session.refresh(row)
    return row


@respx.mock
async def test_it_fetches_a_feed_that_is_not_yet_due(client, session):
    """The whole point: ten minutes into an hour's interval, the feed is still checked."""
    route = respx.get(URL).mock(return_value=httpx.Response(200, text=FEED_XML))
    await _feed(session, last_fetched_at=datetime.now(UTC) - timedelta(minutes=10))

    body = (await client.post("/api/feeds/refresh")).json()

    assert route.call_count == 1
    assert body == {"checked": 1, "new_episodes": 1, "failed": 0}
    assert (await session.execute(select(func.count()).select_from(Episode))).scalar() == 1


@respx.mock
async def test_it_does_not_wait_out_a_backoff(client, session):
    """A feed that has been failing is exactly the one someone wants to try again."""
    route = respx.get(URL).mock(return_value=httpx.Response(200, text=FEED_XML))
    feed = await _feed(
        session,
        last_fetched_at=datetime.now(UTC) - timedelta(minutes=10),
        fetch_error="ConnectError: nope",
        fetch_error_count=5,
    )

    await client.post("/api/feeds/refresh")

    assert route.call_count == 1
    await session.refresh(feed)
    assert feed.fetch_error is None


@respx.mock
async def test_asking_twice_in_a_row_fetches_once(client, session):
    """Pulling to refresh again straight away is not a second request to the publisher."""
    route = respx.get(URL).mock(return_value=httpx.Response(200, text=FEED_XML))
    await _feed(session)

    await client.post("/api/feeds/refresh")
    second = (await client.post("/api/feeds/refresh")).json()

    assert route.call_count == 1
    assert second == {"checked": 0, "new_episodes": 0, "failed": 0}


@respx.mock
async def test_an_inactive_feed_is_left_alone(client, session):
    route = respx.get(URL).mock(return_value=httpx.Response(200, text=FEED_XML))
    await _feed(session, active=False)

    body = (await client.post("/api/feeds/refresh")).json()

    assert route.call_count == 0
    assert body["checked"] == 0


@respx.mock
async def test_a_feed_that_fails_is_counted_and_does_not_fail_the_request(client, session):
    respx.get(URL).mock(return_value=httpx.Response(500))
    await _feed(session)

    response = await client.post("/api/feeds/refresh")

    assert response.status_code == 200
    assert response.json() == {"checked": 1, "new_episodes": 0, "failed": 1}


async def test_it_needs_a_login(session):
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as c:
        assert (await c.post("/api/feeds/refresh")).status_code == 401


@respx.mock
async def test_progress_can_be_read_while_it_runs(client, session):
    """What a client shows instead of a spinner that says nothing."""
    from podarium.jobs import refresh as refresh_job

    seen: list[dict] = []

    async def slow(request):
        # Asked from inside the fetch: the pass is under way and this feed is not done.
        seen.append((await client.get("/api/feeds/refresh/status")).json())
        return httpx.Response(200, text=FEED_XML)

    respx.get(URL).mock(side_effect=slow)
    await _feed(session)

    await client.post("/api/feeds/refresh")

    assert seen == [{"running": True, "total": 1, "done": 0, "new_episodes": 0}]
    after = (await client.get("/api/feeds/refresh/status")).json()
    assert after == {"running": False, "total": 1, "done": 1, "new_episodes": 1}
    assert refresh_job.progress.running is False


async def test_progress_needs_a_login(session):
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as c:
        assert (await c.get("/api/feeds/refresh/status")).status_code == 401
