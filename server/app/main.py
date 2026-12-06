from __future__ import annotations

import uuid
from contextlib import asynccontextmanager
from typing import Iterator

from fastapi import Depends, FastAPI, Query
from sqlalchemy import func, select
from sqlalchemy.engine import Engine
from sqlalchemy.orm import Session

from .db import Base, create_engine_from_url, create_session_factory
from .dedup import DedupStore, RedisZSetDedupStore, build_redis_client
from .models import TrackingEvent
from .schemas import EventBatch, EventListResponse, IngestResponse, StoredEvent
from .service import ingest_events


def create_app(*, engine: Engine, dedup_store: DedupStore, create_tables: bool = False) -> FastAPI:
    session_factory = create_session_factory(engine)

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        if create_tables:
            Base.metadata.create_all(engine)
        yield

    app = FastAPI(title="Member space tracking ingestion", version="1.0.0", lifespan=lifespan)
    app.state.session_factory = session_factory
    app.state.dedup_store = dedup_store

    def get_session() -> Iterator[Session]:
        with session_factory() as session:
            yield session

    @app.get("/healthz")
    def healthz() -> dict[str, str]:
        return {"status": "ok"}

    @app.post("/api/v1/track/events", response_model=IngestResponse)
    def track_events(batch: EventBatch, session: Session = Depends(get_session)) -> IngestResponse:
        result = ingest_events(session, dedup_store, batch.events)
        return IngestResponse(
            accepted=result.accepted,
            stored=result.stored,
            duplicates=result.duplicates,
            duplicate_event_ids=result.duplicate_event_ids,
            request_id=str(uuid.uuid4()),
        )

    @app.get("/api/v1/track/events", response_model=EventListResponse)
    def list_events(
        limit: int = Query(default=50, ge=1, le=200),
        session: Session = Depends(get_session),
    ) -> EventListResponse:
        rows = session.scalars(select(TrackingEvent).order_by(TrackingEvent.created_at, TrackingEvent.id).limit(limit)).all()
        total = session.scalar(select(func.count()).select_from(TrackingEvent)) or 0
        items = [
            StoredEvent(
                id=row.id,
                event_id=row.event_id,
                name=row.name,
                org_id=row.org_id,
                site_id=row.site_id,
                ts=row.client_ts,
                props=row.props,
                created_at=row.created_at.isoformat(),
            )
            for row in rows
        ]
        return EventListResponse(total=total, items=items)

    return app


def build_app_from_env() -> FastAPI:
    from .config import load_settings

    settings = load_settings()
    engine = create_engine_from_url(settings.database_url)
    dedup_store = RedisZSetDedupStore(build_redis_client(settings.redis_url))
    return create_app(engine=engine, dedup_store=dedup_store, create_tables=settings.create_tables)
