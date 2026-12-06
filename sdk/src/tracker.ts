import { EventBuffer, MAX_BUFFER_SIZE, QUEUE_KEY } from "./buffer.js";
import { backoffDelay, MAX_RETRY_DELAY_MS } from "./backoff.js";
import type { FlushReason, KeyValueStorage, QueuedEvent, Scheduler, SendResult, TrackerStats, Transport } from "./types.js";

export const DEFAULT_BATCH_SIZE = 20;
export const DEFAULT_FLUSH_INTERVAL_MS = 10_000;
export const DEFAULT_MAX_BATCH_SIZE = 100;

export interface TrackerOptions {
  endpoint: string;
  storage: KeyValueStorage;
  transport: Transport;
  scheduler?: Scheduler;
  batchSize?: number;
  flushIntervalMs?: number;
  maxBufferSize?: number;
  maxBatchSize?: number;
  maxRetryDelayMs?: number;
  orgId?: string | null;
  siteId?: string | null;
  storageKey?: string;
  eventIdFactory?: () => string;
}

const defaultScheduler: Scheduler = {
  now: () => Date.now(),
  setTimeout: (handler, delayMs) => setTimeout(handler, delayMs) as unknown as number,
  clearTimeout: (handle) => clearTimeout(handle as unknown as ReturnType<typeof setTimeout>),
};

function randomUuid(): string {
  const cryptoApi = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (cryptoApi && typeof cryptoApi.randomUUID === "function") {
    return cryptoApi.randomUUID();
  }
  const hex = "0123456789abcdef";
  let out = "";
  for (let i = 0; i < 36; i += 1) {
    if (i === 8 || i === 13 || i === 18 || i === 23) {
      out += "-";
    } else if (i === 14) {
      out += "4";
    } else {
      out += hex.charAt(Math.floor(Math.random() * 16));
    }
  }
  return out;
}

export class Tracker {
  private readonly endpoint: string;
  private readonly transport: Transport;
  private readonly scheduler: Scheduler;
  private readonly buffer: EventBuffer;
  private readonly batchSize: number;
  private readonly flushIntervalMs: number;
  private readonly maxBatchSize: number;
  private readonly maxRetryDelayMs: number;
  private readonly orgId: string | null;
  private readonly siteId: string | null;
  private readonly eventIdFactory: () => string;
  private readonly counters: TrackerStats;

  private started = false;
  private stopped = false;
  private tickTimer: number | null = null;
  private retryTimer: number | null = null;
  private inFlight: Promise<void> | null = null;

  constructor(options: TrackerOptions) {
    this.endpoint = options.endpoint;
    this.transport = options.transport;
    this.scheduler = options.scheduler ?? defaultScheduler;
    this.batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
    this.flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
    this.maxBatchSize = options.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE;
    this.maxRetryDelayMs = options.maxRetryDelayMs ?? MAX_RETRY_DELAY_MS;
    this.orgId = options.orgId ?? null;
    this.siteId = options.siteId ?? null;
    this.eventIdFactory = options.eventIdFactory ?? randomUuid;
    this.buffer = new EventBuffer(options.storage, options.maxBufferSize ?? MAX_BUFFER_SIZE, options.storageKey ?? QUEUE_KEY);
    this.buffer.load();
    this.counters = {
      queued: this.buffer.size,
      dropped: this.buffer.droppedCount,
      sent: 0,
      retryAttempt: 0,
      lastStatus: null,
      flushes: 0,
    };
  }

  track(name: string, props: Record<string, unknown> = {}, options: { ts?: number; orgId?: string | null; siteId?: string | null } = {}): QueuedEvent {
    if (this.stopped) {
      throw new Error("tracker has been stopped");
    }
    const event: QueuedEvent = {
      event_id: this.eventIdFactory(),
      name,
      props,
      ts: options.ts ?? this.scheduler.now(),
      org_id: options.orgId ?? this.orgId,
      site_id: options.siteId ?? this.siteId,
    };
    this.buffer.add([event]);
    this.syncCounters();
    if (this.buffer.size >= this.batchSize) {
      void this.flush("size");
    }
    return event;
  }

  start(): void {
    if (this.started || this.stopped) {
      return;
    }
    this.started = true;
    if (this.buffer.size > 0) {
      void this.flush("startup");
    }
    this.scheduleTick();
  }

  handleAppHide(): Promise<void> {
    return this.flush("hide");
  }

  flush(reason: FlushReason = "manual"): Promise<void> {
    if (this.stopped) {
      return Promise.resolve();
    }
    if (this.inFlight !== null) {
      return this.inFlight;
    }
    if (this.buffer.size === 0) {
      this.clearRetryTimer();
      return Promise.resolve();
    }
    const run = this.drain(reason);
    this.inFlight = run;
    void run.finally(() => {
      if (this.inFlight === run) {
        this.inFlight = null;
      }
    });
    return run;
  }

  stop(): void {
    this.stopped = true;
    this.started = false;
    if (this.tickTimer !== null) {
      this.scheduler.clearTimeout(this.tickTimer);
      this.tickTimer = null;
    }
    this.clearRetryTimer();
  }

  get pendingCount(): number {
    return this.buffer.size;
  }

  get droppedCount(): number {
    return this.buffer.droppedCount;
  }

  get stats(): TrackerStats {
    return { ...this.counters, queued: this.buffer.size, dropped: this.buffer.droppedCount };
  }

  private async drain(reason: FlushReason): Promise<void> {
    this.clearRetryTimer();
    this.counters.flushes += 1;
    while (!this.stopped && this.buffer.size > 0) {
      const batch = this.buffer.peek(this.maxBatchSize);
      let result: SendResult | null = null;
      try {
        result = await this.transport.send(this.endpoint, batch);
      } catch {
        result = null;
      }
      if (result !== null && result.status >= 200 && result.status < 300) {
        this.buffer.remove(batch.map((event) => event.event_id));
        this.counters.sent += batch.length;
        this.counters.retryAttempt = 0;
        this.counters.lastStatus = result.status;
        this.syncCounters();
        continue;
      }
      if (result !== null) {
        this.counters.lastStatus = result.status;
      } else {
        this.counters.lastStatus = 0;
      }
      this.counters.retryAttempt += 1;
      const retryAfter = result !== null && result.status === 429 ? result.retryAfterMs : null;
      const delay =
        typeof retryAfter === "number" && Number.isFinite(retryAfter) && retryAfter >= 0
          ? retryAfter
          : backoffDelay(this.counters.retryAttempt, this.maxRetryDelayMs);
      this.scheduleRetry(delay);
      this.syncCounters();
      return;
    }
    this.syncCounters();
    if (reason === "retry" && this.buffer.size === 0) {
      this.clearRetryTimer();
    }
  }

  private scheduleRetry(delayMs: number): void {
    if (this.stopped) {
      return;
    }
    this.clearRetryTimer();
    this.retryTimer = this.scheduler.setTimeout(() => {
      this.retryTimer = null;
      void this.flush("retry");
    }, delayMs);
  }

  private clearRetryTimer(): void {
    if (this.retryTimer !== null) {
      this.scheduler.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private scheduleTick(): void {
    if (this.stopped) {
      return;
    }
    this.tickTimer = this.scheduler.setTimeout(() => {
      this.tickTimer = null;
      if (this.stopped) {
        return;
      }
      void this.flush("interval");
      this.scheduleTick();
    }, this.flushIntervalMs);
  }

  private syncCounters(): void {
    this.counters.queued = this.buffer.size;
    this.counters.dropped = this.buffer.droppedCount;
  }
}

export function createTracker(options: TrackerOptions): Tracker {
  const tracker = new Tracker(options);
  tracker.start();
  return tracker;
}
