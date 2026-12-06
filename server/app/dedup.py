from __future__ import annotations

import threading
import time
from typing import Callable, Protocol

from redis import Redis

WINDOW_SECONDS = 24 * 60 * 60
KEY_TTL_SECONDS = WINDOW_SECONDS + 60 * 60
KEY_PREFIX = "trk:dedup:"
KEY_SUFFIX = "z"

Clock = Callable[[], int]


def current_time_ms() -> int:
    return int(time.time() * 1000)


class DedupStore(Protocol):
    """Returns True exactly once per event_id inside the dedupe window."""

    def check_and_mark(self, event_id: str) -> bool: ...


class InMemoryDedupStore:
    """Offline stand-in with the same window semantics, used by unit tests and local demos.

    Only a test double: production uses the Redis-backed store so the window is shared
    by every API process.
    """

    def __init__(self, clock: Clock = current_time_ms, window_seconds: int = WINDOW_SECONDS) -> None:
        self._clock = clock
        self._window_ms = window_seconds * 1000
        self._seen: dict[str, int] = {}
        self._lock = threading.Lock()

    def check_and_mark(self, event_id: str) -> bool:
        now = self._clock()
        with self._lock:
            if len(self._seen) > 10_000:
                self._seen = {key: expiry for key, expiry in self._seen.items() if expiry >= now}
            expiry = self._seen.get(event_id)
            if expiry is not None and expiry >= now:
                return False
            self._seen[event_id] = now + self._window_ms
            return True

    def __len__(self) -> int:
        return len(self._seen)


class RedisZSetDedupStore:
    """Dedupe backed by one Redis sorted set that holds a real 24h sliding window.

    ZADD with NX is atomic, so concurrent writers of the same event_id cannot both
    win. The score of a member is the instant it stops being a duplicate; pruning
    with ZREMRANGEBYSCORE -inf (now) drops only the members whose window has strictly
    passed. A report at exactly the 24h boundary is therefore still a duplicate, and
    the first report after that boundary is stored again.
    """

    def __init__(
        self,
        client: Redis,
        *,
        prefix: str = KEY_PREFIX,
        window_seconds: int = WINDOW_SECONDS,
        ttl_seconds: int = KEY_TTL_SECONDS,
        clock: Clock = current_time_ms,
    ) -> None:
        self._client = client
        self._key = prefix + KEY_SUFFIX
        self._window_ms = window_seconds * 1000
        self._ttl_seconds = ttl_seconds
        self._clock = clock

    @property
    def key(self) -> str:
        return self._key

    @property
    def client(self) -> Redis:
        return self._client

    def check_and_mark(self, event_id: str) -> bool:
        now = self._clock()
        expiry = now + self._window_ms
        pipeline = self._client.pipeline(transaction=True)
        pipeline.zremrangebyscore(self._key, "-inf", "(" + str(now))
        pipeline.zadd(self._key, {event_id: expiry}, nx=True)
        pipeline.expire(self._key, self._ttl_seconds)
        results = pipeline.execute()
        return bool(results[1])


def build_redis_client(redis_url: str) -> Redis:
    kwargs = {"decode_responses": True, "socket_connect_timeout": 5, "socket_timeout": 5}
    try:
        return Redis.from_url(redis_url, protocol=2, **kwargs)
    except TypeError:
        return Redis.from_url(redis_url, **kwargs)