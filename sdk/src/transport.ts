import { parseRetryAfter } from "./backoff.js";
import type { QueuedEvent, SendResult, Transport } from "./types.js";

export interface FetchLikeResponse {
  status: number;
  headers?: { get(name: string): string | null };
}

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<FetchLikeResponse>;

export class HttpTransport implements Transport {
  constructor(
    private readonly fetchImpl: FetchLike,
    private readonly headers: Record<string, string> = {},
    private readonly now: () => number = () => Date.now(),
  ) {}

  async send(endpoint: string, events: QueuedEvent[]): Promise<SendResult> {
    const response = await this.fetchImpl(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", ...this.headers },
      body: JSON.stringify({ events }),
    });
    const retryAfter = response.headers && typeof response.headers.get === "function" ? response.headers.get("retry-after") : null;
    return { status: response.status, retryAfterMs: parseRetryAfter(retryAfter, this.now()) };
  }
}

export interface WxRequestApi {
  request(options: {
    url: string;
    method: "POST";
    header: Record<string, string>;
    data: unknown;
    success: (response: { statusCode: number; header?: Record<string, string> }) => void;
    fail: (error: unknown) => void;
  }): void;
}

export class WxTransport implements Transport {
  constructor(private readonly wx: WxRequestApi, private readonly now: () => number = () => Date.now()) {}

  send(endpoint: string, events: QueuedEvent[]): Promise<SendResult> {
    return new Promise<SendResult>((resolve, reject) => {
      this.wx.request({
        url: endpoint,
        method: "POST",
        header: { "content-type": "application/json" },
        data: { events },
        success: (response) => {
          const header = response.header ?? {};
          const retryAfter = header["Retry-After"] ?? header["retry-after"] ?? null;
          resolve({ status: response.statusCode, retryAfterMs: parseRetryAfter(retryAfter, this.now()) });
        },
        fail: (error) => reject(error instanceof Error ? error : new Error(String(error))),
      });
    });
  }
}
