import { afterEach, expect, test, vi } from "vitest";
import { render } from "solid-js/web";
import { setLocale } from "./i18n";
import { fetchDailyUsage, listSchedules, type ScheduleRow, type SessionRow } from "./api";
import { FleetView } from "./fleet-view";

/**
 * The overview's schedule card, and the one thing that only exists here: it
 * has to learn about a fire that left no session event behind.
 *
 * A schedule that was skipped, missed or never delivered settles on the plugin
 * and broadcasts `plugins.changed` — nothing reaches a session, so nothing
 * moves the overview's `refreshKey`. Keying the read on the plugin registry's
 * own counter is what carries that news to a card someone left open.
 */

const state = vi.hoisted(() => ({ rows: [] as ScheduleRow[] }));
const registry = vi.hoisted(() => ({ bump: () => {} }));

vi.mock("./api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./api")>()),
  fetchDailyUsage: vi.fn(async () => []),
  listSchedules: vi.fn(async () => ({ schedules: state.rows, candidates: [] })),
}));

vi.mock("./plugin-registry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./plugin-registry")>();
  const { createSignal } = await import("solid-js");
  const [version, setVersion] = createSignal(1);
  registry.bump = () => setVersion((n) => n + 1);
  return { ...actual, registryVersion: () => version() };
});

// The dev section reads processes and listens on the window; none of that is
// this card's business, and a mount that starts polling is a slow test.
vi.mock("./fleet-dev", () => ({ FleetDevSection: () => null }));

const session: SessionRow = {
  summary: {
    session_id: "opencode:s1",
    backend: "opencode",
    workspace: "/repo",
    title: "发布流水线",
    started_at: "2026-12-01T00:00:00.000Z",
    last_ts: "2026-12-05T00:00:00.000Z",
    last_seq: 3,
  },
  status: "idle",
  totals: { input: 0, output: 0, cost_usd: 0, tool_calls: 0, cache_read: 0, cache_write: 0 },
};

/** A spent one-shot the plugin disabled itself: exactly what the card is for. */
const missed: ScheduleRow = {
  id: "nightly",
  name: "夜间构建",
  prompt: "跑一遍构建",
  created_by: "opencode:s1",
  enabled: false,
  when: { kind: "at", at: Date.now() - 3_600_000 },
  target: { kind: "session", session_id: "opencode:s1" },
  next_at: null,
  last_run_at: new Date(Date.now() - 3_600_000).toISOString(),
  last_result: "missed",
};

let dispose: (() => void) | undefined;
let host: HTMLDivElement | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  host?.remove();
  host = undefined;
  state.rows = [];
  vi.clearAllMocks();
});

function mount() {
  host = document.createElement("div");
  document.body.append(host);
  dispose = render(
    () => (
      <FleetView
        sessions={[session]}
        now={Date.now()}
        refreshKey={1}
        onOpen={() => {}}
        onOpenProject={() => {}}
      />
    ),
    host,
  );
  return host;
}

test("a pending trend does not claim zero usage before daily data arrives", async () => {
  setLocale("zh");
  let finish!: () => void;
  vi.mocked(fetchDailyUsage).mockImplementationOnce(() => new Promise((resolve) => {
    finish = () => resolve([]);
  }));
  const view = mount();
  expect(view.textContent).not.toContain("近 14 天暂无 Token 用量记录");
  finish();
  await vi.waitFor(() => expect(view.textContent).toContain("近 14 天暂无 Token 用量记录"));
  expect(view.querySelectorAll('[role="img"][tabindex="0"]')).toHaveLength(14);
});

test("a fire that left no session event still reaches the card", async () => {
  setLocale("zh");
  mount();
  await vi.waitFor(() => expect(listSchedules).toHaveBeenCalledTimes(1));
  expect(host!.textContent).not.toContain("夜间构建");

  // The plugin settles the fire and broadcasts `plugins.changed`. No session
  // event comes with it, so `refreshKey` does not move — only the registry's
  // counter does.
  state.rows = [missed];
  registry.bump();

  await vi.waitFor(() => expect(listSchedules).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(host!.textContent).toContain("夜间构建"));
});

test("a fleet with no sessions never asks for schedules", async () => {
  setLocale("zh");
  host = document.createElement("div");
  document.body.append(host);
  dispose = render(
    () => (
      <FleetView
        sessions={[]}
        now={Date.now()}
        refreshKey={1}
        onOpen={() => {}}
        onOpenProject={() => {}}
      />
    ),
    host,
  );
  // A read that would have started has had its chance to start one.
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(listSchedules).not.toHaveBeenCalled();
});
