from __future__ import annotations

import os
import uuid

import pytest

from app.dedup import BUCKET_SECONDS, WINDOW_SECONDS, RedisSetDedupStore, build_redis_client

pytestmark = pytest.mark.skipif(
    not os.environ.get("TRACK_REDIS_URL", "").strip(),
    reason="TRACK_REDIS_URL is not set; the real Redis dedupe tests are skipped",
)


@pytest.fixture
def redis_store(clock):
    client = build_redis_client(os.environ["TRACK_REDIS_URL"])
    prefix = "trk:test:" + uuid.uuid4().hex[:10] + ":"
    store = RedisSetDedupStore(client, prefix=prefix, clock=clock.now_ms)
    try:
        yield store
    finally:
        for key in client.scan_iter(match=prefix + "*"):
            client.delete(key)


def test_markers_live_in_redis_sets_with_a_window_ttl(redis_store, clock) -> None:
    assert redis_store.check_and_mark("redis-set-1") is True
    key = redis_store.bucket_key(clock.now_ms())
    client = redis_store._client
    assert client.type(key) == "set"
    assert client.sismember(key, "redis-set-1")
    ttl = client.ttl(key)
    assert 0 < ttl <= WINDOW_SECONDS + BUCKET_SECONDS


def test_retry_crossing_an_hour_boundary_is_still_a_duplicate(redis_store, clock) -> None:
    assert redis_store.check_and_mark("redis-hour") is True
    clock.advance(59 * 60 * 1000)
    assert redis_store.check_and_mark("redis-hour") is False
    clock.advance(2 * 60 * 1000)
    assert redis_store.check_and_mark("redis-hour") is False


def test_bucket_names_are_hourly(redis_store, clock) -> None:
    first = redis_store.bucket_key(clock.now_ms())
    clock.advance(60 * 60 * 1000)
    second = redis_store.bucket_key(clock.now_ms())
    assert first != second
    assert first.endswith(str(int(1_700_000_000_000 // (BUCKET_SECONDS * 1000))))
