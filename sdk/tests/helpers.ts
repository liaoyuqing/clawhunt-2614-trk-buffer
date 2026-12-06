import type { QueuedEvent, Scheduler, SendResult, Transport } from "../src/types.js";

export function settle(): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

export class ManualScheduler implements Scheduler {
  private readonly timers = new Map<number, { handler: () => void; at: number }>();
  private sequence = 1;
  current = 0;

  now(): number {
    return this.current;
  }

  setTimeout(handler: () => void, delayMs: number): number {
    const id = this.sequence;
    this.sequence += 1;
    this.timers.set(id, { handler, at: this.current + delayMs });
    return id;
  }

  clearTimeout(handle: number): void {
    this.timers.delete(handle);
  }

  pendingDelays(): number[] {
    return [...this.timers.values()].map((timer) => timer.at - this.current).sort((a, b) => a - b);
  }

  get pendingCount(): number {
    return this.timers.size;
  }

  async advance(ms: number): Promise<void> {
    const target = this.current + ms;
    for (let guard = 0; guard < 10_000; guard += 1) {
      let nextId: number | null = null;
      let nextAt = Number.POSITIVE_INFINITY;
      for (const [id, timer] of this.timers) {
        if (timer.at <= target && timer.at < nextAt) {
          nextAt = timer.at;
          nextId = id;
        }
      }
      if (nextId === null) {
        break;
      }
      const timer = this.timers.get(nextId);
      this.timers.delete(nextId);
      this.current = nextAt;
      timer?.handler();
      await settle();
    }
    this.current = Math.max(this.current, target);
  }
}

export interface RecordedCall {
  at: number;
  eventIds: string[];
}

export class FakeTransport implements Transport {
  readonly calls: RecordedCall[] = [];
  readonly acceptedIds: string[] = [];
  readonly accepted = new Set<string>();
  offline = false;
  private queue: Array<SendResult | Error> = [];
  private fallback: SendResult | Error = { status: 200 };

  constructor(private readonly clock: ManualScheduler) {}

  respondOnce(result: SendResult | Error): void {
    this.queue.push(result);
  }

  respondAlways(result: SendResult | Error): void {
    this.fallback = result;
  }

  get attempts(): number {
    return this.calls.length;
  }

  async send(_endpoint: string, events: QueuedEvent[]): Promise<SendResult> {
    this.calls.push({ at: this.clock.now(), eventIds: events.map((event) => event.event_id) });
    if (this.offline) {
      throw new Error("network offline");
    }
    const result = this.queue.length > 0 ? this.queue.shift() : this.fallback;
    if (result instanceof Error) {
      throw result;
    }
    if (result === undefined) {
      return { status: 200 };
    }
    if (result.status >= 200 && result.status < 300) {
      for (const event of events) {
        this.acceptedIds.push(event.event_id);
        this.accepted.add(event.event_id);
      }
    }
    return result;
  }
}

export function sequentialIds(prefix = "evt"): () => string {
  let counter = 0;
  return () => {
    counter += 1;
    return prefix + "-" + String(counter).padStart(4, "0");
  };
}

export function makeEvent(index: number): QueuedEvent {
  return {
    event_id: "seed-" + String(index).padStart(4, "0"),
    name: "page_view",
    props: { index },
    ts: 1_700_000_000_000 + index,
    org_id: null,
    site_id: null,
  };
}
