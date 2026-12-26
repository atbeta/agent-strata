import { afterEach, expect, test, vi } from "vitest";
import { createRoot, createSignal } from "solid-js";
import type { SessionView } from "./api";
import { setLocale } from "./i18n";
import { useSessionComposer } from "./session-composer";

let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  vi.unstubAllGlobals();
  localStorage.clear();
});

function makeView(busy: boolean): SessionView {
  return {
    session_id: "opencode:ses_edit",
    backend: "opencode",
    status: "active",
    busy,
    totals: { input: 0, output: 0, reasoning: 0, cache_read: 0, cache_write: 0, cost_usd: 0 },
    usage: {},
    pending_permissions: [],
    pending_questions: [],
    files_changed: [],
    turns: [
      {
        turn_id: "u1",
        user: [{ type: "text", text: "first" }],
        assistant: busy ? [{ content: [{ type: "text", text: "working..." }], partial: true }] : [],
        tool_calls: [],
      },
      {
        turn_id: "u2",
        user: [{ type: "text", text: "queued follow-up" }],
        assistant: [],
        tool_calls: [],
      },
    ],
  } as unknown as SessionView;
}

test("editing a message while busy requests abort_if_busy on revert before resending", async () => {
  setLocale("zh");
  const calls: { path: string; body?: Record<string, unknown> }[] = [];
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const path = new URL(url, "http://localhost").pathname;
    calls.push({
      path: `${method} ${path}`,
      body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined,
    });
    return Promise.resolve(Response.json({ ok: true }));
  });

  let composer!: ReturnType<typeof useSessionComposer>;
  createRoot((cleanup) => {
    dispose = cleanup;
    composer = useSessionComposer({
      sessionId: () => "opencode:ses_edit",
      view: () => makeView(true),
      booting: () => false,
      caps: () => ({
        extension: "opencode",
        connected: true,
        commands: true,
        shell: false,
        attachments: false,
        revert: true,
        abort: true,
        inbox: false,
      }),
      commands: () => [],
      onBuiltin: () => {},
      options: () => undefined,
      replayPos: () => null,
      refreshView: () => Promise.resolve(),
      sessionActivity: () => [{ id: "opencode:ses_edit", busy: true }],
    });
  });

  composer.editTurn("u2", "queued follow-up");
  expect(composer.editingTurn()).toBe(true);
  composer.setDraft("edited follow-up");
  composer.send();

  await vi.waitFor(() => expect(calls).toHaveLength(2));
  expect(calls[0]).toEqual({
    path: "POST /api/sessions/opencode%3Ases_edit/revert",
    body: { message_id: "u2", abort_if_busy: true },
  });
  expect(calls[1]!.path).toBe("POST /api/sessions/opencode%3Ases_edit/prompt");
  expect(composer.editingTurn()).toBe(false);
});

test("editing a message while idle omits abort_if_busy, and cancelEditTurn exits stuck edit state", async () => {
  setLocale("zh");
  const calls: { path: string; body?: Record<string, unknown> }[] = [];
  let failRevert = true;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const path = new URL(url, "http://localhost").pathname;
    calls.push({
      path: `${method} ${path}`,
      body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined,
    });
    if (path.endsWith("/revert") && failRevert) {
      return Promise.resolve(Response.json({ error: "cannot revert" }, { status: 502 }));
    }
    return Promise.resolve(Response.json({ ok: true }));
  });

  let composer!: ReturnType<typeof useSessionComposer>;
  const [busy] = createSignal(false);
  createRoot((cleanup) => {
    dispose = cleanup;
    composer = useSessionComposer({
      sessionId: () => "opencode:ses_edit",
      view: () => makeView(busy()),
      booting: () => false,
      caps: () => ({
        extension: "opencode",
        connected: true,
        commands: true,
        shell: false,
        attachments: false,
        revert: true,
        abort: true,
        inbox: false,
      }),
      commands: () => [],
      onBuiltin: () => {},
      options: () => undefined,
      replayPos: () => null,
      refreshView: () => Promise.resolve(),
      sessionActivity: () => [],
    });
  });

  composer.editTurn("u2", "queued follow-up");
  composer.setDraft("revised");
  composer.send();

  // Idle edit must not set abort_if_busy; failed revert re-arms editingTurn so
  // the reader can see and cancel it instead of getting stuck silently.
  await vi.waitFor(() =>
    expect(calls).toEqual([
      {
        path: "POST /api/sessions/opencode%3Ases_edit/revert",
        body: { message_id: "u2" },
      },
    ]),
  );
  await vi.waitFor(() => expect(composer.editingTurn()).toBe(true));

  composer.cancelEditTurn();
  expect(composer.editingTurn()).toBe(false);
  failRevert = false;
  composer.send();

  await vi.waitFor(() => expect(calls).toHaveLength(2));
  expect(calls[1]!.path).toBe("POST /api/sessions/opencode%3Ases_edit/prompt");
});

test("editQueuedTurn clears any stale editTurnId before restoring the withdrawn draft", async () => {
  setLocale("zh");
  const calls: string[] = [];
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const path = new URL(url, "http://localhost").pathname;
    calls.push(`${method} ${path}`);
    return Promise.resolve(Response.json({ ok: true }));
  });

  let composer!: ReturnType<typeof useSessionComposer>;
  createRoot((cleanup) => {
    dispose = cleanup;
    composer = useSessionComposer({
      sessionId: () => "opencode:ses_edit",
      view: () => makeView(true),
      booting: () => false,
      caps: () => ({
        extension: "opencode",
        connected: true,
        commands: true,
        shell: false,
        attachments: false,
        revert: true,
        abort: true,
        inbox: true,
      }),
      commands: () => [],
      onBuiltin: () => {},
      options: () => undefined,
      replayPos: () => null,
      refreshView: () => Promise.resolve(),
      sessionActivity: () => [{ id: "opencode:ses_edit", busy: true }],
    });
  });

  // Leftover editTurnId from an earlier edit must not hijack a v2 queued edit.
  composer.editTurn("u1", "old");
  expect(composer.editingTurn()).toBe(true);
  composer.setDraft("");

  composer.editQueuedTurn("u2", "queued follow-up");
  await vi.waitFor(() => expect(composer.draft()).toBe("queued follow-up"));
  expect(composer.editingTurn()).toBe(false);

  composer.setDraft("queued follow-up edited");
  composer.send();
  await vi.waitFor(() =>
    expect(calls).toContain("POST /api/sessions/opencode%3Ases_edit/prompt"),
  );
  expect(calls.some((call) => call.includes("/revert"))).toBe(false);
});
