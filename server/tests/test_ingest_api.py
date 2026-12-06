from __future__ import annotations

from app.dedup import RedisSetDedupStore


def make_event(event_id: str, index: int = 0, name: str = "page_view") -> dict:
    return {
        "event_id": event_id,
        "name": name,
        "ts": 1_700_000_000_000 + index,
        "props": {"index": index},
    }


def post_batch(client, events: list[dict]) -> dict:
    response = client.post("/api/v1/track/events", json={"events": events})
    assert response.status_code == 200, response.text
    return response.json()


def stored_event_ids(client) -> list[str]:
    response = client.get("/api/v1/track/events", params={"limit": 200})
    assert response.status_code == 200, response.text
    body = response.json()
    return [item["event_id"] for item in body["items"]]


def test_new_batch_is_stored(client) -> None:
    body = post_batch(client, [make_event("new-1"), make_event("new-2", 1), make_event("new-3", 2)])
    assert body["accepted"] == 3
    assert body["stored"] == 3
    assert body["duplicates"] == 0
    assert body["duplicate_event_ids"] == []
    assert sorted(stored_event_ids(client)) == ["new-1", "new-2", "new-3"]


def test_replayed_batch_is_accepted_but_stored_once(client) -> None:
    events = [make_event("dup-1"), make_event("dup-2", 1), make_event("dup-3", 2)]
    first = post_batch(client, events)
    assert (first["accepted"], first["stored"], first["duplicates"]) == (3, 3, 0)

    second = post_batch(client, events)
    assert second["accepted"] == 3
    assert second["stored"] == 0
    assert second["duplicates"] == 3
    assert sorted(second["duplicate_event_ids"]) == ["dup-1", "dup-2", "dup-3"]

    ids = stored_event_ids(client)
    assert sorted(ids) == ["dup-1", "dup-2", "dup-3"]
    assert len(ids) == 3


def test_same_event_twice_inside_one_batch_is_stored_once(client) -> None:
    body = post_batch(client, [make_event("inline-1"), make_event("inline-1", 1), make_event("inline-2", 2)])
    assert body["accepted"] == 3
    assert body["stored"] == 2
    assert body["duplicates"] == 1
    assert body["duplicate_event_ids"] == ["inline-1"]
    assert sorted(stored_event_ids(client)) == ["inline-1", "inline-2"]


def test_dedupe_window_expires_after_24_hours(client, clock) -> None:
    post_batch(client, [make_event("window-1")])
    clock.advance(23 * 60 * 60 * 1000)
    duplicate = post_batch(client, [make_event("window-1")])
    assert (duplicate["stored"], duplicate["duplicates"]) == (0, 1)

    clock.advance(2 * 60 * 60 * 1000)
    after_window = post_batch(client, [make_event("window-1")])
    assert after_window["stored"] == 1
    assert after_window["duplicates"] == 0
    assert stored_event_ids(client).count("window-1") == 2


def test_blank_event_id_is_rejected(client) -> None:
    response = client.post("/api/v1/track/events", json={"events": [make_event("   ")]})
    assert response.status_code == 422


def test_empty_batch_is_rejected(client) -> None:
    response = client.post("/api/v1/track/events", json={"events": []})
    assert response.status_code == 422


def test_list_endpoint_reports_total(client) -> None:
    post_batch(client, [make_event("list-1")])
    response = client.get("/api/v1/track/events", params={"limit": 1})
    body = response.json()
    assert body["total"] == 1
    assert len(body["items"]) == 1
    assert body["items"][0]["name"] == "page_view"
    assert body["items"][0]["props"] == {"index": 0}


def test_redis_backend_is_in_use_when_configured(client, dedup_store) -> None:
    if not isinstance(dedup_store, RedisSetDedupStore):
        return
    post_batch(client, [make_event("redis-1")])
    keys = list(dedup_store._client.scan_iter(match=dedup_store._prefix + "*"))
    assert keys, "expected at least one dedupe bucket key in Redis"
    assert any(dedup_store._client.sismember(key, "redis-1") for key in keys)
