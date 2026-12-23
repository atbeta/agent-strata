import { afterEach, describe, expect, test } from "bun:test";
import { eventRoute } from "../src/event-routes";

const originalSetInterval = globalThis.setInterval;
const originalClearInterval = globalThis.clearInterval;

afterEach(() => {
  globalThis.setInterval = originalSetInterval;
  globalThis.clearInterval = originalClearInterval;
});

async function readChunk(reader: ReadableStreamDefaultReader<unknown>): Promise<string> {
  const result = await Promise.race([
    reader.read(),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("stream read timeout")), 1000)),
  ]);
  const value = result.value;
  if (typeof value === "string" && value.length > 0) return value;
  if (value instanceof Uint8Array) return new TextDecoder().decode(value);
  throw new Error("empty stream chunk");
}

describe("/stream heartbeat modes", () => {
  test("default heartbeat stays an SSE comment, while heartbeat=event emits a JSON frame without session_id", async () => {
    const timers: Array<() => void> = [];
    globalThis.setInterval = ((fn: () => void) => {
      timers.push(fn);
      return 1 as unknown as ReturnType<typeof setInterval>;
    }) as typeof setInterval;
    globalThis.clearInterval = (() => {}) as typeof clearInterval;

    const run = async (query: string): Promise<string[]> => {
      const subscribers = new Set<(payload: unknown) => void>();
      const res = (await eventRoute(
        new Request(`http://127.0.0.1/stream${query}`),
        "/stream",
        {
          subscribers,
          activeSyncs: new Map(),
        } as unknown as Parameters<typeof eventRoute>[2],
      ))!;
      const reader = res.body!.getReader();
      const first = await readChunk(reader);
      const timer = timers[timers.length - 1]!;
      timer();
      const second = await readChunk(reader);
      await reader.cancel();
      expect(subscribers.size).toBe(0);
      return [first, second];
    };

    const [defFirst = "", defSecond = ""] = await run("");
    expect(JSON.parse(defFirst.replace(/^data: /, "").trim()).type).toBe("service.connected");
    expect(defSecond).toBe(": hb\n\n");

    const [evFirst = "", evSecond = ""] = await run("?heartbeat=event");
    expect(evFirst).toContain("service.connected");
    const frame = JSON.parse(evSecond.replace(/^data: /, "").trim()) as Record<string, unknown>;
    expect(frame.type).toBe("service.heartbeat");
    expect("session_id" in frame).toBe(false);
  });
});
