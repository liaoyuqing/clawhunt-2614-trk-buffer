from __future__ import annotations

import os
import uuid

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.pool import StaticPool

from app.db import Base
from app.dedup import InMemoryDedupStore, RedisZSetDedupStore, build_redis_client
from app.main import create_app


class FakeClock:
    def __init__(self, start_ms: int = 1_700_000_000_000) -> None:
        self.value = start_ms

    def now_ms(self) -> int:
        return self.value

    def advance(self, milliseconds: int) -> None:
        self.value += milliseconds


@pytest.fixture
def clock() -> FakeClock:
    return FakeClock()


@pytest.fixture
def engine():
    url = os.environ.get("TRACK_DATABASE_URL", "").strip()
    if url:
        eng = create_engine(url, pool_pre_ping=True, future=True)
        Base.metadata.drop_all(eng)
        Base.metadata.create_all(eng)
        try:
            yield eng
        finally:
            Base.metadata.drop_all(eng)
            eng.dispose()
    else:
        eng = create_engine(
            "sqlite+pysqlite://",
            connect_args={"check_same_thread": False},
            poolclass=StaticPool,
            future=True,
        )
        Base.metadata.create_all(eng)
        try:
            yield eng
        finally:
            Base.metadata.drop_all(eng)
            eng.dispose()


@pytest.fixture
def dedup_store(clock):
    url = os.environ.get("TRACK_REDIS_URL", "").strip()
    if not url:
        yield InMemoryDedupStore(clock=clock.now_ms)
        return
    client = build_redis_client(url)
    prefix = "trk:test:" + uuid.uuid4().hex[:10] + ":"
    store = RedisZSetDedupStore(client, prefix=prefix, clock=clock.now_ms)
    try:
        yield store
    finally:
        for key in client.scan_iter(match=prefix + "*"):
            client.delete(key)


@pytest.fixture
def client(engine, dedup_store):
    app = create_app(engine=engine, dedup_store=dedup_store)
    with TestClient(app) as test_client:
        yield test_client
