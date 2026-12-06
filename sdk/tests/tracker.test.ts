import { describe, expect, it } from "vitest";
import { QUEUE_KEY } from "../src/buffer.js";
import { MemoryStorage } from "../src/storage.js";
import { Tracker } from "../src/tracker.js";
import type { TrackerOptions } from "../src/tracker.js";
import { FakeTransport, ManualScheduler, sequentialIds, settle } from "./helpers.js";

const ENDPOINT = "https://collect.example.test/v1/track/events";

interface Harness {
  scheduler: ManualScheduler;
  transport: FakeTransport;
  storage: MemoryStorage;
  tracker: Tracker;
}

function build(overrides: Partial<TrackerOptions> = {}): Harness {
  const scheduler = new ManualScheduler();
  const transport = new FakeTransport(scheduler);
  const storage = new MemoryStorage();
  const tracker = new Tracker({
    endpoint: ENDPOINT,
    storage,
    transport,
    scheduler,
    eventIdFactory: sequentialIds(),
    ...overrides,
  });
  return { scheduler, transport, storage, tracker };
}

async function trackMany(tracker: Tracker, count: number): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    tracker.track("page_view", { index });
  }
  await settle();
}

describe("flush triggers", () => {
  it("flushes only when the queue reaches the 20 event batch size", async () => {
    const { transport, tracker } = build();
    await trackMany(tracker, 19);
    expect(transport.attempts).toBe(0);
    expect(tracker.pendingCount).toBe(19);

    tracker.track("page_view", { index: 19 });
    await settle();
    expect(transport.attempts).toBe(1);
    expect(transport.calls[0]?.eventIds).toHaveLength(20);
    expect(tracker.pendingCount).toBe(0);
  });

  it("flushes every 10 seconds even below the batch size", async () => {
    const { scheduler, transport, tracker } = build();
    tracker.start();
    tracker.track("app_open", { scene: "home" });
    await scheduler.advance(9_999);
    expect(transport.attempts).toBe(0);
    await scheduler.advance(1);
    expect(transport.attempts).toBe(1);
    expect(transport.calls[0]?.eventIds).toHaveLength(1);
  });

  it("flushes immediately when the mini program enters the background", async () => {
    const { transport, tracker } = build();
    tracker.track("page_view", { page: "home" });
    tracker.track("page_view", { page: "detail" });
    await tracker.handleAppHide();
    expect(transport.attempts).toBe(1);
    expect(transport.calls[0]?.eventIds).toHaveLength(2);
    expect(tracker.pendingCount).toBe(0);
  });

  it("keeps pending events when the batch upload fails and removes them after success", async () => {
    const { scheduler, transport, tracker } = build();
    transport.respondOnce({ status: 500 });
    await trackMany(tracker, 20);
    expect(tracker.pendingCount).toBe(20);
    await scheduler.advance(2000);
    expect(tracker.pendingCount).toBe(0);
    expect(transport.accepted.size).toBe(20);
  });
});

describe("retry policy", () => {
  it("waits 2s, 4s, 8s, 16s, 32s and then 60s between failed attempts", async () => {
    const { scheduler, transport, tracker } = build();
    transport.respondAlways({ status: 503 });
    await trackMany(tracker, 20);
    expect(transport.calls.map((call) => call.at)).toEqual([0]);
    expect(scheduler.pendingDelays()).toEqual([2000]);

    const waits = [2000, 4000, 8000, 16000, 32000];
    const expectedTimes = [0];
    let elapsed = 0;
    for (const wait of waits) {
      elapsed += wait;
      expectedTimes.push(elapsed);
      await scheduler.advance(wait);
      expect(transport.calls.map((call) => call.at)).toEqual(expectedTimes);
    }
    expect(scheduler.pendingDelays()).toEqual([60000]);

    await scheduler.advance(60000);
    expect(transport.calls.at(-1)?.at).toBe(122000);
    expect(scheduler.pendingDelays()).toEqual([60000]);
  });

  it("honors Retry-After on 429 instead of the exponential step", async () => {
    const { scheduler, transport, tracker } = build();
    transport.respondOnce({ status: 429, retryAfterMs: 7000 });
    await trackMany(tracker, 20);
    expect(transport.attempts).toBe(1);
    expect(scheduler.pendingDelays()).toEqual([7000]);

    await scheduler.advance(6_999);
    expect(transport.attempts).toBe(1);
    await scheduler.advance(1);
    expect(transport.attempts).toBe(2);
    expect(transport.accepted.size).toBe(20);
    expect(tracker.pendingCount).toBe(0);
  });

  it("falls back to the exponential step when 429 has no Retry-After", async () => {
    const { scheduler, transport, tracker } = build();
    transport.respondOnce({ status: 429, retryAfterMs: null });
    await trackMany(tracker, 20);
    expect(scheduler.pendingDelays()).toEqual([2000]);
  });

  it("treats thrown network errors as retryable and reuses the same event ids", async () => {
    const { scheduler, transport, tracker } = build();
    transport.offline = true;
    await trackMany(tracker, 20);
    await scheduler.advance(2000);
    expect(transport.attempts).toBe(2);
    expect(transport.calls[0]?.eventIds).toEqual(transport.calls[1]?.eventIds);
    transport.offline = false;
    await scheduler.advance(4000);
    expect(transport.accepted.size).toBe(20);
  });
});

describe("buffer limits inside the tracker", () => {
  it("drops the oldest events past the buffer cap and exposes the dropped counter", async () => {
    const { storage, tracker } = build({ maxBufferSize: 3, batchSize: 100 });
    for (let index = 0; index < 5; index += 1) {
      tracker.track("page_view", { index });
    }
    expect(tracker.pendingCount).toBe(3);
    expect(tracker.droppedCount).toBe(2);
    expect(tracker.stats.dropped).toBe(2);

    const persisted = JSON.parse(storage.getItem(QUEUE_KEY) ?? "{}") as { dropped: number; events: Array<{ event_id: string }> };
    expect(persisted.dropped).toBe(2);
    expect(persisted.events.map((event) => event.event_id)).toEqual(["evt-0003", "evt-0004", "evt-0005"]);
  });

  it("restores the dropped counter after a restart", async () => {
    const scheduler = new ManualScheduler();
    const storage = new MemoryStorage();
    const first = new Tracker({ endpoint: ENDPOINT, storage, transport: new FakeTransport(scheduler), scheduler, maxBufferSize: 2, batchSize: 100, eventIdFactory: sequentialIds("first") });
    first.track("page_view", { index: 0 });
    first.track("page_view", { index: 1 });
    first.track("page_view", { index: 2 });
    expect(first.droppedCount).toBe(1);

    const second = new Tracker({ endpoint: ENDPOINT, storage, transport: new FakeTransport(scheduler), scheduler, maxBufferSize: 2, batchSize: 100, eventIdFactory: sequentialIds("second") });
    expect(second.droppedCount).toBe(1);
    expect(second.pendingCount).toBe(2);
  });
});
