import { describe, expect, it } from "vitest";
import { DROPPED_KEY, EventBuffer, MAX_BUFFER_SIZE, QUEUE_KEY } from "../src/buffer.js";
import { MemoryStorage } from "../src/storage.js";
import { makeEvent } from "./helpers.js";

function seedBuffer(count: number, storage: MemoryStorage): EventBuffer {
  const buffer = new EventBuffer(storage);
  buffer.add(Array.from({ length: count }, (_, index) => makeEvent(index)));
  return buffer;
}

describe("EventBuffer", () => {
  it("persists to the trk_queue key with a versioned envelope", () => {
    const storage = new MemoryStorage();
    const buffer = seedBuffer(3, storage);
    expect(buffer.size).toBe(3);
    const raw = storage.getItem(QUEUE_KEY);
    expect(raw).not.toBeNull();
    const parsed = JSON.parse(raw ?? "{}") as { v: number; dropped: number; events: unknown[] };
    expect(parsed.v).toBe(1);
    expect(parsed.dropped).toBe(0);
    expect(parsed.events).toHaveLength(3);
  });

  it("keeps at most 500 events and drops the oldest first", () => {
    const storage = new MemoryStorage();
    const buffer = seedBuffer(MAX_BUFFER_SIZE, storage);
    expect(buffer.size).toBe(500);
    expect(buffer.droppedCount).toBe(0);

    const dropped = buffer.add([makeEvent(500)]);
    expect(dropped).toBe(1);
    expect(buffer.size).toBe(500);
    expect(buffer.droppedCount).toBe(1);
    const ids = buffer.eventIds;
    expect(ids[0]).toBe("seed-0001");
    expect(ids[499]).toBe("seed-0500");

    const persisted = JSON.parse(storage.getItem(QUEUE_KEY) ?? "{}") as { dropped: number; events: unknown[] };
    expect(persisted.dropped).toBe(1);
    expect(persisted.events).toHaveLength(500);
  });

  it("counts every overflow event and keeps counting on repeated overflow", () => {
    const storage = new MemoryStorage();
    const buffer = seedBuffer(500, storage);
    buffer.add([makeEvent(500), makeEvent(501), makeEvent(502)]);
    expect(buffer.size).toBe(500);
    expect(buffer.droppedCount).toBe(3);
    expect(buffer.eventIds[0]).toBe("seed-0003");
  });

  it("restores queue contents and the dropped counter after a restart", () => {
    const storage = new MemoryStorage();
    seedBuffer(500, storage).add([makeEvent(500)]);
    expect(storage.getItem(DROPPED_KEY)).toBe("1");
    const restored = new EventBuffer(storage);
    expect(restored.load()).toBe(500);
    expect(restored.size).toBe(500);
    expect(restored.droppedCount).toBe(1);
    expect(restored.eventIds[0]).toBe("seed-0001");
    expect(restored.eventIds[499]).toBe("seed-0500");
  });

  it("keeps accumulating the dropped counter across restarts", () => {
    const storage = new MemoryStorage();
    seedBuffer(MAX_BUFFER_SIZE, storage).add([makeEvent(500)]);
    const restored = new EventBuffer(storage);
    restored.load();
    restored.add([makeEvent(501), makeEvent(502)]);
    expect(restored.droppedCount).toBe(3);
    expect(storage.getItem(DROPPED_KEY)).toBe("3");

    const again = new EventBuffer(storage);
    again.load();
    expect(again.droppedCount).toBe(3);
    again.add([makeEvent(503)]);
    expect(again.droppedCount).toBe(4);
    expect(again.size).toBe(MAX_BUFFER_SIZE);
  });

  it("survives a corrupted queue envelope without losing the dropped counter", () => {
    const storage = new MemoryStorage();
    storage.setItem(DROPPED_KEY, "7");
    storage.setItem(QUEUE_KEY, "{not json");
    const buffer = new EventBuffer(storage);
    expect(buffer.load()).toBe(0);
    expect(buffer.size).toBe(0);
    expect(buffer.droppedCount).toBe(7);
  });

  it("removes acknowledged events and persists the new queue", () => {
    const storage = new MemoryStorage();
    const buffer = seedBuffer(3, storage);
    const removed = buffer.remove(["seed-0000", "seed-0001"]);
    expect(removed).toBe(2);
    expect(buffer.size).toBe(1);
    const restored = new EventBuffer(storage);
    restored.load();
    expect(restored.eventIds).toEqual(["seed-0002"]);
  });

  it("recovers from corrupt storage instead of crashing", () => {
    const storage = new MemoryStorage();
    storage.setItem(QUEUE_KEY, "{not json");
    const buffer = new EventBuffer(storage);
    expect(buffer.load()).toBe(0);
    expect(buffer.size).toBe(0);
    expect(storage.getItem(QUEUE_KEY)).toBeNull();
  });
});
