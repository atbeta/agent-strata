import { afterEach, expect, test, vi } from "vitest";
import { createSignal, type Resource } from "solid-js";
import { render } from "solid-js/web";
import type { DevProcess } from "./api";
import { BackgroundPanel } from "./background-panel";
import { setLocale } from "./i18n";

let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
  setLocale("zh");
});

function fakeResource(list: () => DevProcess[]): Resource<DevProcess[]> {
  return Object.assign(list, {
    state: "ready" as const,
    loading: false,
    error: undefined,
    latest: list(),
  }) as unknown as Resource<DevProcess[]>;
}

const proc = (over: Partial<DevProcess>): DevProcess => ({
  id: "dev_1",
  session_id: "opencode:s1",
  command: "bun run dev",
  cwd: "/repo/apps/web",
  pid: 1234,
  started_at: Date.now() - 5_000,
  exit_code: null,
  stopped: false,
  state: "running",
  ...over,
});

test("BackgroundPanel sorts running first, exposes port links, restarts, and clears finished rows", async () => {
  setLocale("zh");
  const restarted: string[] = [];
  const deleted: string[] = [];
  const [list, setList] = createSignal<DevProcess[]>([
    proc({
      id: "dev_lost",
      command: "vite preview",
      state: "lost",
      exit_code: 1,
      port: 4173,
      started_at: 2_000,
      lost: { process: "gone", port_held: true, port_holders: [9999] },
    }),
    proc({
      id: "dev_run",
      command: "bun run dev",
      state: "running",
      port: 5173,
      started_at: 1_000,
    }),
    proc({
      id: "dev_stop",
      command: "npm test -- --watch",
      state: "stopped",
      stopped: true,
      exit_code: 0,
      started_at: 3_000,
    }),
  ]);

  vi.stubGlobal("fetch", () =>
    Promise.resolve(
      Response.json({
        process: list()[0],
        lines: [
          { at: 1, stream: "out", text: "ready on 4173" },
          { at: 2, stream: "err", text: "port busy" },
        ],
      }),
    ),
  );

  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(
    () => (
      <BackgroundPanel
        processes={fakeResource(list)}
        onStop={async () => {}}
        onRestart={async (id) => {
          restarted.push(id);
        }}
        onDelete={async (id) => {
          deleted.push(id);
          setList((prev) => prev.filter((p) => p.id !== id));
        }}
        onRetry={() => {}}
      />
    ),
    host,
  );

  // Running process is sorted to the top, followed by newest stopped, then lost.
  const rows = [...host.querySelectorAll("li")];
  expect(rows.map((li) => li.textContent)).toHaveLength(3);
  expect(rows[0]!.textContent).toContain("bun run dev");
  expect(rows[1]!.textContent).toContain("npm test -- --watch");
  expect(rows[2]!.textContent).toContain("vite preview");

  // Running process with a port gets a clickable local URL link.
  const portLink = rows[0]!.querySelector<HTMLAnchorElement>('a[href="http://localhost:5173"]');
  expect(portLink).not.toBeNull();
  expect(portLink!.textContent?.trim()).toBe(":5173");

  // Lost row shows only concise "已失联" when collapsed (does not dump port-holder prose into the row).
  expect(rows[2]!.textContent).toContain("已失联");
  expect(rows[2]!.textContent).not.toContain("PID 9999");

  // Expanding the lost row reveals the full lost/port detail, PID, folder, and logs.
  rows[2]!.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click();
  await vi.waitFor(() => {
    expect(rows[2]!.textContent).toContain("PID 9999");
    expect(rows[2]!.textContent).toContain("ready on 4173");
    expect(rows[2]!.textContent).toContain("web");
  });

  // Restart button works on the running row.
  rows[0]!.querySelector<HTMLButtonElement>('button[aria-label="重启"]')!.click();
  await vi.waitFor(() => expect(restarted).toEqual(["dev_run"]));

  // Clear finished removes both finished records and leaves the running one intact.
  const clearBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("清除已结束"));
  expect(clearBtn).toBeDefined();
  clearBtn!.click();
  await vi.waitFor(() => expect(deleted.sort()).toEqual(["dev_lost", "dev_stop"]));
  expect(host.querySelectorAll("li")).toHaveLength(1);
});

test("ProcessLogs stops polling for finished processes and copies logs", async () => {
  setLocale("zh");
  const copied: string[] = [];
  vi.stubGlobal("navigator", {
    ...navigator,
    clipboard: {
      writeText: async (text: string) => {
        copied.push(text);
      },
    },
  });
  let fetches = 0;
  vi.stubGlobal("fetch", () => {
    fetches += 1;
    return Promise.resolve(
      Response.json({
        process: proc({ state: "stopped", stopped: true, exit_code: 0 }),
        lines: [
          { at: 1, stream: "out", text: "line 1" },
          { at: 2, stream: "out", text: "line 2" },
        ],
      }),
    );
  });

  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(
    () => (
      <BackgroundPanel
        processes={fakeResource(() => [proc({ id: "dev_done", state: "stopped", stopped: true, exit_code: 0 })])}
        onStop={async () => {}}
        onDelete={async () => {}}
        onRetry={() => {}}
      />
    ),
    host,
  );

  host.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click();
  await vi.waitFor(() => expect(host.textContent).toContain("line 2"));
  expect(fetches).toBe(1);

  const copyBtn = host.querySelector<HTMLButtonElement>('button[aria-label="复制日志"]');
  expect(copyBtn).not.toBeNull();
  copyBtn!.click();
  await vi.waitFor(() => expect(copied).toEqual(["line 1\nline 2"]));
});
