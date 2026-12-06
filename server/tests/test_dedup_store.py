from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor


def test_first_marker_wins(dedup_store) -> None:
    assert dedup_store.check_and_mark("evt-a") is True
    assert dedup_store.check_and_mark("evt-a") is False
    assert dedup_store.check_and_mark("evt-b") is True


def test_different_ids_are_all_new(dedup_store) -> None:
    results = [dedup_store.check_and_mark("evt-" + str(index)) for index in range(10)]
    assert results == [True] * 10


def test_window_expiry_allows_the_same_id_again(dedup_store, clock) -> None:
    assert dedup_store.check_and_mark("evt-window") is True
    clock.advance(23 * 60 * 60 * 1000)
    assert dedup_store.check_and_mark("evt-window") is False
    clock.advance(60 * 60 * 1000)
    assert dedup_store.check_and_mark("evt-window") is False
    clock.advance(60 * 60 * 1000)
    assert dedup_store.check_and_mark("evt-window") is True


def test_concurrent_callers_see_exactly_one_winner(dedup_store) -> None:
    def call(_index: int) -> bool:
        return dedup_store.check_and_mark("evt-race")

    with ThreadPoolExecutor(max_workers=16) as pool:
        results = list(pool.map(call, range(16)))
    assert results.count(True) == 1
    assert results.count(False) == 15
