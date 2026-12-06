from __future__ import annotations

import uuid
from typing import Any

from pydantic import BaseModel, ConfigDict, Field, field_validator

MAX_BATCH_EVENTS = 500


class TrackEventIn(BaseModel):
    model_config = ConfigDict(extra="ignore")

    event_id: str = Field(min_length=1, max_length=64)
    name: str = Field(min_length=1, max_length=128)
    ts: int = Field(ge=0)
    props: dict[str, Any] = Field(default_factory=dict)
    org_id: uuid.UUID | None = None
    site_id: uuid.UUID | None = None

    @field_validator("event_id")
    @classmethod
    def event_id_must_not_be_blank(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("event_id must not be blank")
        return cleaned


class EventBatch(BaseModel):
    model_config = ConfigDict(extra="ignore")

    events: list[TrackEventIn] = Field(min_length=1, max_length=MAX_BATCH_EVENTS)


class IngestResponse(BaseModel):
    accepted: int
    stored: int
    duplicates: int
    duplicate_event_ids: list[str] = Field(default_factory=list)
    request_id: str


class StoredEvent(BaseModel):
    id: uuid.UUID
    event_id: str
    name: str
    org_id: uuid.UUID | None
    site_id: uuid.UUID | None
    ts: int
    props: dict[str, Any]
    created_at: str


class EventListResponse(BaseModel):
    total: int
    items: list[StoredEvent]
