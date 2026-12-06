from __future__ import annotations

import os
import uuid

import pytest

from app.dedup import KEY_TTL_SECONDS, WINDOW_SECONDS, RedisZSetDedupStore, build_redis_client

pytestmark = pytest.mark.skipif(
    not os.environ.get("TRACK_REDIS_URL", "").strip(),
    reason="TRACK_REDIS_URL is not set; the real Redis dedupe tests are skipped",
)

HOUR_MS = 60 * 60 * 1000


@pytest.fixture
def redis_store(clock):
    client = build_redis_client(os.environ["TRACK_REDIS_URL"])
    prefix = "trk:test:" + uuid.uuid4().hex[:10] + ":"
    store = RedisZSetDedupStore(client, prefix=prefix, clock=clock.now_ms)
    try:
        yield store
    finally:
        for key in client.scan_iter(match=prefix + "*"):
            client.delete(key)


def test_markers_live_in_one_sorted_set_with_a_window_ttl(redis_store, clock) -> None:
    first_seen = clock.now_ms()
    assert redis_store.check_and_mark("redis-zset-1") is True
    client = redis_store.client
    key = redis_store.key
    assert client.type(key) == "zset"
    score = client.zscore(key, "redis-zset-1")
    assert score == first_seen + WINDOW_SECONDS * 1000
    ttl = client.ttl(key)
    assert 0 < ttl <= KEY_TTL_SECONDS


def test_sliding_window_dedupes_until_24h_then_accepts_again(redis_store, clock) -> None:
    assert redis_store.check_and_mark("redis-window") is True
    clock.advance(23 * HOUR_MS)
    assert redis_store.check_and_mark("redis-window") is False
    clock.advance(HOUR_MS)
    assert redis_store.check_and_mark("redis-window") is False
    assert redis_store.client.zcard(redis_store.key) == 1
    clock.advance(HOUR_MS)
    assert redis_store.check_and_mark("redis-window") is True
    assert redis_store.client.zcard(redis_store.key) == 1


def test_api_stores_one_row_while_the_window_is_open(client, clock) -> None:
    def post() -> dict:
        response = client.post("/api/v1/track/events", json={"events": [{"event_id": "window-api", "name": "page_view", "ts": 1_700_000_000_000, "props": {}}]})
        assert response.status_code == 200, response.text
        return response.json()

    def total() -> int:
        return client.get("/api/v1/track/events", params={"limit": 10}).json()["total"]

    assert post()["stored"] == 1
    clock.advance(23 * HOUR_MS)
    at_23h = post()
    assert (at_23h["stored"], at_23h["duplicates"]) == (0, 1)
    clock.advance(HOUR_MS)
    at_24h = post()
    assert (at_24h["stored"], at_24h["duplicates"]) == (0, 1)
    assert total() == 1
    clock.advance(HOUR_MS)
    after_window = post()
    assert (after_window["stored"], after_window["duplicates"]) == (1, 0)
    assert total() == 2