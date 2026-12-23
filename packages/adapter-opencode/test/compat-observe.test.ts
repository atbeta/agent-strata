import { describe, expect, test } from "bun:test";
import {
  checkEventEnvelope,
  checkHtmlOnJsonEndpoint,
  checkRows,
  CompatObserver,
  normalizeRouteTemplate,
  type CompatWarning,
} from "../src/compat-observe";
import { createVersionedOpencodeClient } from "../src/v2-client";

describe("compat signal pure checks", () => {
  test("flags 200 text/html on JSON routes only, templates route ids, ignores SSE and non-2xx", () => {
    expect(checkHtmlOnJsonEndpoint(200, "text/html; charset=utf-8", "/api/session/ses_12345678abcdef")).toEqual({
      code: "api.compat.html",
      probe: "/session/:id",
      detail: "status=200 content-type=text/html",
    });
    expect(checkHtmlOnJsonEndpoint(200, "application/json", "/api/session")).toBeUndefined();
    expect(checkHtmlOnJsonEndpoint(200, "text/html", "/event")).toBeUndefined();
    expect(checkHtmlOnJsonEndpoint(401, "text/html", "/api/session")).toBeUndefined();
    expect(checkHtmlOnJsonEndpoint(500, "text/html", "/api/session")).toBeUndefined();
    expect(normalizeRouteTemplate("/api/session/ses_abc/msg_123")).toBe("/session/:id/:id");
  });

  test("list checks accept empty arrays and valid rows, never log key names or values, and cap sample size", () => {
    expect(checkRows("session.list", [])).toBeUndefined();
    expect(checkRows("session.list", [{ id: "s1", title: "hello" }])).toBeUndefined();

    const shape = checkRows("session.list", { secretInternalKey: "secretValue" });
    expect(shape?.code).toBe("api.compat.list_shape");
    expect(JSON.stringify(shape)).not.toContain("secretInternalKey");
    expect(JSON.stringify(shape)).not.toContain("secretValue");
    expect(JSON.stringify(checkRows("p", null))).not.toContain("nullx");

    const badRow = checkRows("session.list", [{ id: "ok" }, { id: "", title: "SECRET_TITLE" }]);
    expect(badRow?.code).toBe("api.compat.item_id");
    expect(badRow?.detail).toContain("badRowAt=1");
    expect(JSON.stringify(badRow)).not.toContain("SECRET_TITLE");

    // O(1) sample cap: rows 0..31 are checked plus last; middle row 40 in a 100-row list is not scanned.
    const big = Array.from({ length: 100 }, (_, i) => ({ id: `s${i}` }));
    big[40] = { id: "" };
    expect(checkRows("session.list", big)).toBeUndefined();
    big[99] = { id: "" };
    expect(checkRows("session.list", big)?.detail).toContain("badRowAt=99");

    const hostile = new Proxy({}, { get() { throw new Error("trap"); }, ownKeys() { throw new Error("keys"); } });
    expect(() => checkRows("hostile", hostile)).not.toThrow();
  });

  test("event envelope check is O(1) on envelope type only", () => {
    expect(checkEventEnvelope("session.idle")).toBeUndefined();
    expect(checkEventEnvelope("")?.code).toBe("api.compat.event_shape");
    expect(checkEventEnvelope(undefined)?.code).toBe("api.compat.event_shape");
  });
});

describe("CompatObserver throttling without timers", () => {
  test("emits once immediately, suppresses for cooldown, then reports suppressed count", () => {
    let clock = 1_000_000;
    const warnings: CompatWarning[] = [];
    const obs = new CompatObserver({ warn: (w) => warnings.push(w), cooldownMs: 1000, now: () => clock });

    obs.report({ code: "api.compat.list_shape", probe: "session.list", detail: "d1" });
    for (let i = 0; i < 100; i++) {
      obs.report({ code: "api.compat.list_shape", probe: "session.list", detail: `d${i}` });
    }
    // Different probe emits independently right away.
    obs.report({ code: "api.compat.item_id", probe: "project.list", detail: "other" });
    expect(warnings).toHaveLength(2);
    expect(warnings[0]?.suppressed).toBe(0);

    clock += 999;
    obs.report({ code: "api.compat.list_shape", probe: "session.list", detail: "still cooling" });
    expect(warnings).toHaveLength(2);

    clock += 2;
    obs.report({ code: "api.compat.list_shape", probe: "session.list", detail: "next window" });
    expect(warnings).toHaveLength(3);
    expect(warnings[2]?.suppressed).toBe(101);
  });

  test("bounds tracked keys, tolerates throwing sinks and never throws", () => {
    const obs = new CompatObserver({
      maxKeys: 5,
      cooldownMs: 1000,
      now: () => 1000,
      warn: () => {
        throw new Error("sink boom");
      },
    });
    expect(() => {
      for (let i = 0; i < 30; i++) obs.report({ code: "api.compat.html", probe: `/r/${i}`, detail: "d" });
    }).not.toThrow();
    expect(obs.trackedSignals).toBeLessThanOrEqual(5);
  });
});

describe("client hook zero-behavior-change guarantee", () => {
  const sessionRow = { id: "s1", slug: "s1", directory: "/repo", time: { created: 1, updated: 1 } };

  function makeClient(responseBody: unknown, status = 200, observe?: (s: unknown) => void) {
    return createVersionedOpencodeClient({
      baseUrl: "http://fake",
      apiVersion: "v2",
      onCompatSignal: observe,
      fetch: (async (input: Request | URL | string) => {
        const url = input instanceof Request ? new URL(input.url) : new URL(String(input), "http://fake");
        if (url.pathname.endsWith("/project")) return Response.json([{ id: "p1", worktree: "/repo" }]);
        if (url.pathname.endsWith("/session")) {
          return Response.json(responseBody, { status });
        }
        return Response.json({}, { status: 200 });
      }) as typeof fetch,
    });
  }

  test("valid lists produce identical results with and without observer and emit no signals", async () => {
    const signals: unknown[] = [];
    const plain = makeClient({ data: [sessionRow] });
    const watched = makeClient({ data: [sessionRow] }, 200, (s) => signals.push(s));
    const [a, b] = await Promise.all([plain.session.list(), watched.session.list()]);
    expect(b.data).toEqual(a.data);
    expect(signals).toEqual([]);

    const emptySignals: unknown[] = [];
    const emptyPlain = makeClient({ data: [] });
    const emptyWatched = makeClient({ data: [] }, 200, (s) => emptySignals.push(s));
    const [ea, eb] = await Promise.all([emptyPlain.session.list(), emptyWatched.session.list()]);
    expect(eb.data).toEqual(ea.data);
    expect(emptySignals).toEqual([]);
  });

  test("rows missing id warn with item_id while returning the exact same data as an unobserved client", async () => {
    const signals: { code: string }[] = [];
    const row = { slug: "no-id-row", title: "x" };
    const plain = makeClient({ data: [row] });
    const watched = makeClient({ data: [row] }, 200, (s) => signals.push(s as { code: string }));
    const [a, b] = await Promise.all([plain.session.list(), watched.session.list()]);
    expect(b.data).toEqual(a.data);
    expect(signals).toHaveLength(1);
    expect(signals[0]?.code).toBe("api.compat.item_id");
  });

  test("bad list shape warns yet preserves the original throw behavior byte-for-byte", async () => {
    const codes: string[] = [];
    const plain = makeClient({ data: { nested: "wrong" } });
    const watched = makeClient({ data: { nested: "wrong" } }, 200, (s) => codes.push((s as { code: string }).code));
    let plainErr: unknown;
    let watchedErr: unknown;
    try {
      await plain.session.list();
    } catch (e) {
      plainErr = e;
    }
    try {
      await watched.session.list();
    } catch (e) {
      watchedErr = e;
    }
    expect(plainErr).toBeDefined();
    expect(String(watchedErr)).toBe(String(plainErr));
    expect(codes).toEqual(["api.compat.list_shape"]);
  });

  test("HTTP 500 error responses do not emit compatibility warnings", async () => {
    const codes: string[] = [];
    const watched = makeClient({ message: "internal error" }, 500, (s) => codes.push((s as { code: string }).code));
    await watched.session.list().catch(() => {});
    expect(codes).toEqual([]);
  });
});
