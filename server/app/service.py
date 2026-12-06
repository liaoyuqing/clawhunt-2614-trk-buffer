from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timezone

from sqlalchemy.orm import Session

from .dedup import DedupStore
from .models import TrackingEvent
from .schemas import TrackEventIn


@dataclass
class IngestResult:
    accepted: int
    stored: int
    duplicates: int
    duplicate_event_ids: list[str] = field(default_factory=list)


def ingest_events(session: Session, dedup_store: DedupStore, events: list[TrackEventIn]) -> IngestResult:
    accepted = len(events)
    stored = 0
    duplicate_event_ids: list[str] = []
    now = datetime.now(timezone.utc)
    for event in events:
        if not dedup_store.check_and_mark(event.event_id):
            duplicate_event_ids.append(event.event_id)
            continue
        session.add(
            TrackingEvent(
                event_id=event.event_id,
                name=event.name,
                org_id=event.org_id,
                site_id=event.site_id,
                client_ts=event.ts,
                props=event.props,
                updated_at=now,
            )
        )
        stored += 1
    session.commit()
    return IngestResult(
        accepted=accepted,
        stored=stored,
        duplicates=accepted - stored,
        duplicate_event_ids=duplicate_event_ids,
    )
