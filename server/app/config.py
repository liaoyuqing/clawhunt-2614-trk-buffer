from __future__ import annotations

import os
from dataclasses import dataclass


@dataclass(frozen=True)
class Settings:
    database_url: str
    redis_url: str
    create_tables: bool


def load_settings() -> Settings:
    database_url = os.environ.get("TRACK_DATABASE_URL", "").strip()
    redis_url = os.environ.get("TRACK_REDIS_URL", "").strip()
    if not database_url:
        raise RuntimeError("TRACK_DATABASE_URL is required (SQLAlchemy URL for the PostgreSQL instance in use)")
    if not redis_url:
        raise RuntimeError("TRACK_REDIS_URL is required (Redis URL used for the event_id dedupe window)")
    create_tables = os.environ.get("TRACK_CREATE_TABLES", "0").strip() in {"1", "true", "TRUE"}
    return Settings(database_url=database_url, redis_url=redis_url, create_tables=create_tables)
