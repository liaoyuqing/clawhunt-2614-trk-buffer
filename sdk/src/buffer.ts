import type { KeyValueStorage, QueuedEvent } from "./types.js";

export const QUEUE_KEY = "trk_queue";
export const MAX_BUFFER_SIZE = 500;

export interface PersistedQueue {
  v: 1;
  dropped: number;
  events: QueuedEvent[];
}

function isQueuedEvent(value: unknown): value is QueuedEvent {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return typeof candidate.event_id === "string" && typeof candidate.name === "string" && typeof candidate.ts === "number";
}

export class EventBuffer {
  private events: QueuedEvent[] = [];
  private dropped = 0;

  constructor(
    private readonly storage: KeyValueStorage,
    private readonly maxSize: number = MAX_BUFFER_SIZE,
    private readonly storageKey: string = QUEUE_KEY,
  ) {}

  load(): number {
    const raw = this.storage.getItem(this.storageKey);
    if (raw === null) {
      this.events = [];
      this.dropped = 0;
      return 0;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.events = [];
      this.dropped = 0;
      this.storage.removeItem(this.storageKey);
      return 0;
    }
    if (Array.isArray(parsed)) {
      const restored = parsed.filter(isQueuedEvent);
      this.events = restored.slice(-this.maxSize);
      this.dropped = 0;
    } else {
      const record = parsed as Partial<PersistedQueue>;
      const restored = Array.isArray(record.events) ? record.events.filter(isQueuedEvent) : [];
      this.events = restored.slice(-this.maxSize);
      this.dropped = typeof record.dropped === "number" && Number.isFinite(record.dropped) ? record.dropped : 0;
    }
    return this.events.length;
  }

  add(events: QueuedEvent[]): number {
    let droppedNow = 0;
    for (const event of events) {
      this.events.push(event);
    }
    while (this.events.length > this.maxSize) {
      this.events.shift();
      this.dropped += 1;
      droppedNow += 1;
    }
    this.persist();
    return droppedNow;
  }

  peek(limit: number = this.events.length): QueuedEvent[] {
    return this.events.slice(0, limit);
  }

  remove(eventIds: Iterable<string>): number {
    const target = new Set(eventIds);
    const before = this.events.length;
    this.events = this.events.filter((event) => !target.has(event.event_id));
    const removed = before - this.events.length;
    if (removed > 0) {
      this.persist();
    }
    return removed;
  }

  clear(): void {
    this.events = [];
    this.dropped = 0;
    this.persist();
  }

  persist(): void {
    const payload: PersistedQueue = { v: 1, dropped: this.dropped, events: this.events };
    this.storage.setItem(this.storageKey, JSON.stringify(payload));
  }

  get size(): number {
    return this.events.length;
  }

  get droppedCount(): number {
    return this.dropped;
  }

  get eventIds(): string[] {
    return this.events.map((event) => event.event_id);
  }
}
