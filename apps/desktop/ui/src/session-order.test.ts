import { describe, expect, test } from "bun:test";
import {
  compareProjectEntries,
  compareProjectRows,
  rememberBusySince,
  type ProjectOrderEntry,
  type SessionOrderRow,
} from "./session-order";

function row(id: string, lastTs: string, busy = false): SessionOrderRow {
  return { summary: { session_id: id, last_ts: lastTs }, busy };
}

function order(rows: readonly SessionOrderRow[], busySince: ReadonlyMap<string, string>): string[] {
  return [...rows]
    .sort((a, b) => compareProjectRows(a, b, busySince))
    .map((row) => row.summary.session_id);
}

describe("project session order", () => {
  test("keeps initially running A and B stable while their events advance", () => {
    const busySince = new Map<string, string>();
    const initial = [
      row("a", "2026-10-30T10:00:00.000Z", true),
      row("b", "2026-10-30T11:00:00.000Z", true),
    ];
    rememberBusySince(busySince, initial);
    expect(order(initial, busySince)).toEqual(["b", "a"]);

    const next = [
      row("a", "2026-10-30T13:00:00.000Z", true),
      row("b", "2026-10-30T12:00:00.000Z", true),
    ];
    rememberBusySince(busySince, next);
    expect(order(next, busySince)).toEqual(["b", "a"]);
    expect([...busySince]).toEqual([
      ["a", "2026-10-30T10:00:00.000Z"],
      ["b", "2026-10-30T11:00:00.000Z"],
    ]);
  });

  test("moves newly running C up once, then keeps it stable", () => {
    const busySince = new Map<string, string>();
    const initial = [
      row("a", "2026-10-30T10:00:00.000Z", true),
      row("b", "2026-10-30T11:00:00.000Z", true),
      row("c", "2026-10-30T12:00:00.000Z"),
    ];
    rememberBusySince(busySince, initial);
    expect(order(initial, busySince)).toEqual(["b", "a", "c"]);

    const started = [
      row("a", "2026-10-30T10:30:00.000Z", true),
      row("b", "2026-10-30T11:30:00.000Z", true),
      row("c", "2026-10-30T12:30:00.000Z", true),
    ];
    rememberBusySince(busySince, started);
    expect(order(started, busySince)).toEqual(["c", "b", "a"]);

    const next = [
      row("a", "2026-10-30T15:00:00.000Z", true),
      row("b", "2026-10-30T14:00:00.000Z", true),
      row("c", "2026-10-30T13:00:00.000Z", true),
    ];
    rememberBusySince(busySince, next);
    expect(order(next, busySince)).toEqual(["c", "b", "a"]);
  });

  test("clears an idle session and reorders it when it runs again", () => {
    const busySince = new Map<string, string>();
    const running = [
      row("a", "2026-10-30T12:00:00.000Z", true),
      row("b", "2026-10-30T11:00:00.000Z", true),
    ];
    rememberBusySince(busySince, running);
    expect(order(running, busySince)).toEqual(["a", "b"]);

    const idle = [row("a", "2026-10-30T13:00:00.000Z"), running[1]!];
    rememberBusySince(busySince, idle);
    expect(busySince.has("a")).toBe(false);
    expect(order(idle, busySince)).toEqual(["b", "a"]);

    const restarted = [
      row("a", "2026-10-30T10:00:00.000Z", true),
      row("b", "2026-10-30T14:00:00.000Z", true),
    ];
    rememberBusySince(busySince, restarted);
    expect(order(restarted, busySince)).toEqual(["b", "a"]);
    expect(busySince.get("a")).toBe("2026-10-30T10:00:00.000Z");
  });

  test("drops a session that left the list", () => {
    const busySince = new Map<string, string>();
    rememberBusySince(busySince, [row("a", "2026-10-30T12:00:00.000Z", true), row("b", "2026-10-30T11:00:00.000Z", true)]);
    rememberBusySince(busySince, [row("b", "2026-10-30T11:00:00.000Z", true)]);
    expect([...busySince.keys()]).toEqual(["b"]);
  });

  test("uses session id as the deterministic tie-breaker", () => {
    const busySince = new Map<string, string>();
    const running = [
      row("b", "2026-10-30T12:00:00.000Z", true),
      row("a", "2026-10-30T12:00:00.000Z", true),
    ];
    rememberBusySince(busySince, running);
    expect(order(running, busySince)).toEqual(["a", "b"]);

    const idle = [row("b", "2026-10-30T12:00:00.000Z"), row("a", "2026-10-30T12:00:00.000Z")];
    expect(order(idle, busySince)).toEqual(["a", "b"]);
  });
});

describe("project directory order", () => {
  const orderDirs = (entries: readonly ProjectOrderEntry[], busySince: ReadonlyMap<string, string>) =>
    [...entries].sort((a, b) => compareProjectEntries(a, b, busySince)).map((e) => e.dir);

  test("orders loaded and off-page directories together by recency and keeps empty ones after", () => {
    const busySince = new Map<string, string>();
    const entries: ProjectOrderEntry[] = [
      { dir: "/empty-b" },
      { dir: "/oldest", lastTs: "2026-01-01T00:00:00.000Z" },
      { dir: "/empty-a" },
      { dir: "/mid", lastTs: "2026-02-01T00:00:00.000Z" },
      { dir: "/recent", first: row("r1", "2026-03-01T00:00:00.000Z"), lastTs: "2026-03-01T00:00:00.000Z" },
    ];
    expect(orderDirs(entries, busySince)).toEqual(["/recent", "/mid", "/oldest", "/empty-b", "/empty-a"]);

    // Loading /oldest gives it a first row with the same timestamp — its place must not move.
    const expanded = entries.map((e) =>
      e.dir === "/oldest" ? { ...e, first: row("o1", "2026-01-01T00:00:00.000Z") } : e,
    );
    expect(orderDirs(expanded, busySince)).toEqual(["/recent", "/mid", "/oldest", "/empty-b", "/empty-a"]);
  });

  test("keeps busy projects ahead of idle and off-page ones, breaking timestamp ties by dir", () => {
    const busySince = new Map<string, string>();
    const running = row("b1", "2026-01-01T00:00:00.000Z", true);
    rememberBusySince(busySince, [running]);
    const entries: ProjectOrderEntry[] = [
      { dir: "/tie-b", lastTs: "2026-02-01T00:00:00.000Z" },
      { dir: "/tie-a", first: row("z9", "2026-02-01T00:00:00.000Z"), lastTs: "2026-02-01T00:00:00.000Z" },
      { dir: "/busy", first: running, lastTs: "2026-01-01T00:00:00.000Z" },
    ];
    expect(orderDirs(entries, busySince)).toEqual(["/busy", "/tie-a", "/tie-b"]);
  });
});
