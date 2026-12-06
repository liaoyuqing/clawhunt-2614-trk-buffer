from __future__ import annotations

import threading
import time
from typing import Callable, Protocol

from redis import Redis

WINDOW_SECONDS = 24 * 60 * 60
BUCKET_SECONDS = 60 * 60
KEY_PREFIX = "trk:dedup:"

Clock = Callable[[], int]


def current_time_ms() -> int:
    return int(time.time() * 1000)


class DedupStore(Protocol):
    """Returns True exactly once per event_id inside the dedupe window."""

    def check_and_mark(self, event_id: str) -> bool: ...


class InMemoryDedupStore:
    """Offline stand-in with the same window semantics, used by unit tests and local demos."""

    def __init__(self, clock: Clock = current_time_ms, window_seconds: int = WINDOW_SECONDS) -> None:
        self._clock = clock
        self._window_ms = window_seconds * 1000
        self._seen: dict[str, int] = {}
        self._lock = threading.Lock()

    def check_and_mark(self, event_id: str) -> bool:
        now = self._clock()
        with self._lock:
            if len(self._seen) > 10_000:
                self._seen = {key: expiry for key, expiry in self._seen.items() if expiry > now}
            expiry = self._seen.get(event_id)
            if expiry is not None and expiry > now:
                return False
            self._seen[event_id] = now + self._window_ms
            return True

    def __len__(self) -> int:
        return len(self._seen)


class RedisSetDedupStore:
    """Dedupe backed by Redis SETs, one set per UTC hour bucket, 24h sliding window.

    SADD is atomic, so concurrent identical event_ids cannot both be stored. Each
    bucket key is kept for 25 hours so a retry that crosses an hour boundary is still
    recognised, and a duplicate after the window is accepted again.
    """

    def __init__(
        self,
        client: Redis,
        *,
        prefix: str = KEY_PREFIX,
        window_seconds: int = WINDOW_SECONDS,
        clock: Clock = current_time_ms,
    ) -> None:
        self._client = client
        self._prefix = prefix
        self._window_seconds = window_seconds
        self._clock = clock

    def bucket_key(self, ms: int) -> str:
        return f"{self._prefix}{int(ms // (BUCKET_SECONDS * 1000))}"

    def buckets_to_scan(self, ms: int) -> list[str]:
        return [self.bucket_key(ms - index * BUCKET_SECONDS * 1000) for index in range(1, 25)]

    def check_and_mark(self, event_id: str) -> bool:
        now = self._clock()
        current = self.bucket_key(now)
        added = int(self._client.sadd(current, event_id))
        self._client.expire(current, self._window_seconds + BUCKET_SECONDS)
        if added == 0:
            return False
        pipeline = self._client.pipeline(transaction=False)
        for key in self.buckets_to_scan(now):
            pipeline.sismember(key, event_id)
        if any(pipeline.execute()):
            # The marker just written belongs to a duplicate whose original marker lives
            # in an older bucket; remove it so a duplicate attempt cannot slide the
            # 24h window forward.
            self._client.srem(current, event_id)
            return False
        return True


def build_redis_client(redis_url: str) -> Redis:
    kwargs = {"decode_responses": True, "socket_connect_timeout": 5, "socket_timeout": 5}
    try:
        return Redis.from_url(redis_url, protocol=2, **kwargs)
    except TypeError:
        return Redis.from_url(redis_url, **kwargs)
