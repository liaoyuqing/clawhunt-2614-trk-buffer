export interface QueuedEvent {
  event_id: string;
  name: string;
  props: Record<string, unknown>;
  ts: number;
  org_id: string | null;
  site_id: string | null;
}

export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface SendResult {
  status: number;
  retryAfterMs?: number | null;
}

export interface Transport {
  send(endpoint: string, events: QueuedEvent[]): Promise<SendResult>;
}

export interface Scheduler {
  now(): number;
  setTimeout(handler: () => void, delayMs: number): number;
  clearTimeout(handle: number): void;
}

export type FlushReason = "size" | "interval" | "hide" | "startup" | "retry" | "manual";

export interface TrackerStats {
  queued: number;
  dropped: number;
  sent: number;
  retryAttempt: number;
  lastStatus: number | null;
  flushes: number;
}
