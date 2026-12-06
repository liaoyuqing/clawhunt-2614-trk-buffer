import { describe, expect, it } from "vitest";
import { backoffDelay, parseRetryAfter } from "../src/backoff.js";

describe("backoffDelay", () => {
  it("follows 2s, 4s, 8s, 16s, 32s and then stays at the 60s ceiling", () => {
    const sequence = [1, 2, 3, 4, 5, 6, 7, 8].map((attempt) => backoffDelay(attempt));
    expect(sequence).toEqual([2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000]);
  });

  it("never exceeds a caller supplied ceiling", () => {
    expect([1, 2, 3, 4].map((attempt) => backoffDelay(attempt, 5000))).toEqual([2000, 4000, 5000, 5000]);
  });

  it("treats the first attempt as index zero and ignores non-positive attempts", () => {
    expect(backoffDelay(0)).toBe(2000);
    expect(backoffDelay(-3)).toBe(2000);
  });
});

describe("parseRetryAfter", () => {
  it("reads delta seconds", () => {
    expect(parseRetryAfter("7", 0)).toBe(7000);
    expect(parseRetryAfter("0", 0)).toBe(0);
    expect(parseRetryAfter("2.5", 0)).toBe(2500);
  });

  it("reads an HTTP-date and never returns a negative wait", () => {
    const now = Date.parse("2027-01-01T00:00:00Z");
    expect(parseRetryAfter(new Date(now + 3000).toUTCString(), now)).toBeGreaterThanOrEqual(0);
    expect(parseRetryAfter(new Date(now + 3000).toUTCString(), now)).toBeLessThanOrEqual(3000);
    expect(parseRetryAfter(new Date(now - 3000).toUTCString(), now)).toBe(0);
  });

  it("returns null for missing or malformed values", () => {
    expect(parseRetryAfter(null, 0)).toBeNull();
    expect(parseRetryAfter(undefined, 0)).toBeNull();
    expect(parseRetryAfter("   ", 0)).toBeNull();
    expect(parseRetryAfter("soon", 0)).toBeNull();
    expect(parseRetryAfter("-5", 0)).toBeNull();
  });
});
