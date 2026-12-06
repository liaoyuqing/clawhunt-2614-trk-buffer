import { describe, expect, it } from "vitest";
import { QUEUE_KEY } from "../src/buffer.js";
import { MemoryStorage } from "../src/storage.js";
import { Tracker } from "../src/tracker.js";
import type { QueuedEvent, SendResult, Transport } from "../src/types.js";
import { FakeTransport, ManualScheduler, sequentialIds, settle } from "./helpers.js";

const ENDPOINT = "https://collect.example.test/v1/track/events";

class DedupingTransport implements Transport {
  readonly stored: string[] = [];
  readonly attempts: number[] = [];
  private lostResponses: number;

  constructor(private readonly clock: ManualScheduler, lostResponses: number) {
    this.lostResponses = lostResponses;
  }

  async send(_endpoint: string, events: QueuedEvent[]): Promise<SendResult> {
    this.attempts.push(this.clock.now());
    for (const event of events) {
      if (!this.stored.includes(event.event_id)) {
        this.stored.push(event.event_id);
      }
    }
    if (this.lostResponses > 0) {
      this.lostResponses -= 1;
      throw new Error("response lost after the server committed the batch");
    }
    return { status: 200 };
  }
}

function buildOfflineTracker() {
  const scheduler = new ManualScheduler();
  const transport = new FakeTransport(scheduler);
  transport.offline = true;
  const storage = new MemoryStorage();
  const tracker = new Tracker({ endpoint: ENDPOINT, storage, transport, scheduler, eventIdFactory: sequentialIds() });
  return { scheduler, transport, storage, tracker };
}

describe("exactly once delivery", () => {
  it("delivers all buffered events exactly once after connectivity comes back", async () => {
    const { scheduler, transport, storage, tracker } = buildOfflineTracker();
    for (let index = 0; index < 20; index += 1) {
      tracker.track("page_view", { index });
    }
    await settle();
    expect(tracker.pendingCount).toBe(20);
    await scheduler.advance(2000);
    await scheduler.advance(4000);
    await scheduler.advance(8000);
    expect(transport.attempts).toBe(4);
    expect(tracker.pendingCount).toBe(20);

    transport.offline = false;
    await scheduler.advance(16000);
    expect(transport.attempts).toBe(5);
    expect(transport.acceptedIds).toHaveLength(20);
    expect(new Set(transport.acceptedIds).size).toBe(20);
    expect(tracker.pendingCount).toBe(0);
    const persisted = JSON.parse(storage.getItem(QUEUE_KEY) ?? "{}") as { events: unknown[] };
    expect(persisted.events).toHaveLength(0);
  });

  it("survives a lost response without storing events twice when the server dedupes by event_id", async () => {
    const scheduler = new ManualScheduler();
    const transport = new DedupingTransport(scheduler, 1);
    const storage = new MemoryStorage();
    const tracker = new Tracker({ endpoint: ENDPOINT, storage, transport, scheduler, eventIdFactory: sequentialIds() });
    for (let index = 0; index < 20; index += 1) {
      tracker.track("page_view", { index });
    }
    await settle();
    expect(transport.stored).toHaveLength(20);
    expect(tracker.pendingCount).toBe(20);

    await scheduler.advance(2000);
    expect(transport.attempts).toEqual([0, 2000]);
    expect(transport.stored).toHaveLength(20);
    expect(new Set(transport.stored).size).toBe(20);
    expect(tracker.pendingCount).toBe(0);
  });

  it("replays the persisted queue on the next launch", async () => {
    const firstScheduler = new ManualScheduler();
    const storage = new MemoryStorage();
    const offlineTransport = new FakeTransport(firstScheduler);
    offlineTransport.offline = true;
    const first = new Tracker({
      endpoint: ENDPOINT,
      storage,
      transport: offlineTransport,
      scheduler: firstScheduler,
      eventIdFactory: sequentialIds("boot"),
    });
    for (let index = 0; index < 5; index += 1) {
      first.track("page_view", { index });
    }
    expect(first.pendingCount).toBe(5);

    const secondScheduler = new ManualScheduler();
    const onlineTransport = new FakeTransport(secondScheduler);
    const restarted = new Tracker({
      endpoint: ENDPOINT,
      storage,
      transport: onlineTransport,
      scheduler: secondScheduler,
      eventIdFactory: sequentialIds("next"),
    });
    expect(restarted.pendingCount).toBe(5);
    restarted.start();
    await settle();
    expect(onlineTransport.accepted.size).toBe(5);
    expect(onlineTransport.calls[0]?.eventIds).toEqual(["boot-0001", "boot-0002", "boot-0003", "boot-0004", "boot-0005"]);
    expect(restarted.pendingCount).toBe(0);
  });
});
