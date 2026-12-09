"""A show set to stream on demand writes nothing unasked.

"On demand" is an auto-download count of zero, for the show or inherited. New episodes
are listed as ever; nothing is fetched until someone asks. Queueing is not asking: the
queue holds it as a stream, and offers a download for when one is wanted.
"""

import httpx
import pytest
from sqlalchemy import select

from podarium.auth import current_user
from podarium.main import app
from podarium.models import DownloadJob, Episode, Feed, JobSource
from podarium.services import get_app_settings


@pytest.fixture
async def client(user):
    app.dependency_overrides[current_user] = lambda: user
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as c:
        yield c
    app.dependency_overrides.clear()


async def _episode(session, *, global_count: int, feed_count: int | None) -> Episode:
    (await get_app_settings(session)).global_auto_download_count = global_count
    feed = Feed(feed_url="https://a.example/f.xml", title="Show", auto_download_count=feed_count)
    session.add(feed)
    await session.commit()
    await session.refresh(feed)
    episode = Episode(feed_id=feed.id, guid="ep-1", title="One", enclosure_url="https://cdn.example/1.mp3")
    session.add(episode)
    await session.commit()
    await session.refresh(episode)
    return episode


async def _jobs(session):
    return (await session.execute(select(DownloadJob))).scalars().all()


@pytest.mark.parametrize("global_count, feed_count", [(0, None), (5, 0)])
async def test_queueing_an_on_demand_episode_fetches_nothing(session, client, global_count, feed_count):
    episode = await _episode(session, global_count=global_count, feed_count=feed_count)

    response = await client.post("/api/queue", json={"episode_id": episode.id})

    assert response.status_code in (200, 201)
    assert [item["episode_id"] for item in response.json()] == [episode.id]
    assert await _jobs(session) == []


@pytest.mark.parametrize("global_count, feed_count", [(5, None), (0, 3)])
async def test_queueing_from_a_show_that_downloads_still_fetches(session, client, global_count, feed_count):
    episode = await _episode(session, global_count=global_count, feed_count=feed_count)

    await client.post("/api/queue", json={"episode_id": episode.id})

    assert [job.source for job in await _jobs(session)] == [JobSource.queue]


async def test_the_download_offered_in_the_queue_still_works(session, client):
    episode = await _episode(session, global_count=0, feed_count=None)
    await client.post("/api/queue", json={"episode_id": episode.id})

    response = await client.post(f"/api/episodes/{episode.id}/download")

    assert response.status_code < 300
    assert [job.source for job in await _jobs(session)] == [JobSource.manual]
