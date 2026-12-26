import { afterEach, expect, test, vi } from "vitest";
import { createSignal, type Resource } from "solid-js";
import { render } from "solid-js/web";
import type { DevProcess } from "./api";
import { BackgroundPanel } from "./background-panel";
import { DisplayError } from "./errors";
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

/** A promise the test settles by hand, so a row can be held pending for as long as the test needs. */
function deferred() {
  let resolve!: () => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = () => res();
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** The row showing this command — rows are sorted and can disappear, so ask by name each time. */
function rowOf(host: HTMLElement, command: string): HTMLLIElement {
  const li = [...host.querySelectorAll("li")].find((el) => el.textContent?.includes(command));
  if (!li) throw new Error(`no row for ${command}`);
  return li;
}

const button = (row: HTMLElement, label: string): HTMLButtonElement => {
  const found = row.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  if (!found) throw new Error(`no ${label} button`);
  return found;
};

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

test("clear finished stays usable while another row is restarting", async () => {
  setLocale("zh");
  const restarting = deferred();
  const deleted: string[] = [];
  const [list, setList] = createSignal<DevProcess[]>([
    proc({ id: "dev_a", command: "bun run dev", state: "running", port: 5173, started_at: 1_000 }),
    proc({ id: "dev_b", command: "npm test -- --watch", state: "stopped", stopped: true, exit_code: 0, started_at: 2_000 }),
  ]);

  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(
    () => (
      <BackgroundPanel
        processes={fakeResource(list)}
        onStop={async () => {}}
        onRestart={() => restarting.promise}
        onDelete={async (id) => {
          deleted.push(id);
          setList((prev) => prev.filter((p) => p.id !== id));
        }}
        onRetry={() => {}}
      />
    ),
    host,
  );

  button(rowOf(host, "bun run dev"), "重启").click();
  await vi.waitFor(() => expect(button(rowOf(host, "bun run dev"), "正在重启").disabled).toBe(true));

  // A restart can hold a row for as long as the service waits for the port, so
  // it must not hold the clear control hostage: the finished records are
  // unrelated to what that row is waiting on.
  const clearBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("清除已结束"));
  expect(clearBtn).toBeDefined();
  expect(clearBtn!.disabled).toBe(false);
  clearBtn!.click();
  await vi.waitFor(() => expect(deleted).toEqual(["dev_b"]));
  expect(host.querySelectorAll("li")).toHaveLength(1);
  // Clearing did not touch the pending restart either way.
  expect(button(rowOf(host, "bun run dev"), "正在重启").disabled).toBe(true);

  restarting.resolve();
  await vi.waitFor(() => expect(button(rowOf(host, "bun run dev"), "重启").disabled).toBe(false));
});

test("a stop on one row leaves another row's pending restart pending, and neither failure erases the other", async () => {
  setLocale("zh");
  const restarting = deferred();
  const stopping = deferred();
  const [list] = createSignal<DevProcess[]>([
    proc({ id: "dev_a", command: "bun run dev", state: "running", port: 5173, started_at: 1_000 }),
    proc({ id: "dev_b", command: "vite preview", state: "running", port: 4173, started_at: 2_000 }),
  ]);

  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(
    () => (
      <BackgroundPanel
        processes={fakeResource(list)}
        onStop={() => stopping.promise}
        onRestart={() => restarting.promise}
        onDelete={async () => {}}
        onRetry={() => {}}
      />
    ),
    host,
  );

  button(rowOf(host, "bun run dev"), "重启").click();
  await vi.waitFor(() => expect(button(rowOf(host, "bun run dev"), "正在重启").disabled).toBe(true));
  button(rowOf(host, "vite preview"), "停止").click();

  // The second row's action must not cancel the first row's: with one shared
  // slot, B's stop took the slot, A's spinner went away and its buttons came
  // back — pressing them again would have spawned a second stop-and-start.
  await vi.waitFor(() => {
    const a = rowOf(host, "bun run dev");
    const b = rowOf(host, "vite preview");
    expect(button(a, "正在重启").disabled).toBe(true);
    expect(button(a, "停止").disabled).toBe(true);
    expect(button(b, "正在停止").disabled).toBe(true);
    expect(button(b, "重启").disabled).toBe(true);
  });

  restarting.reject(new DisplayError("A 重启失败"));
  stopping.reject(new DisplayError("B 停止失败"));

  // Both failures are on screen at once, each under the row it belongs to.
  await vi.waitFor(() => {
    expect(rowOf(host, "bun run dev").textContent).toContain("A 重启失败");
    expect(rowOf(host, "vite preview").textContent).toContain("B 停止失败");
  });
  expect(button(rowOf(host, "bun run dev"), "重启").disabled).toBe(false);
  expect(button(rowOf(host, "vite preview"), "停止").disabled).toBe(false);
});

test("clear finished keeps clearing after one record refuses, and summarises what stayed", async () => {
  setLocale("zh");
  const deleted: string[] = [];
  const [list, setList] = createSignal<DevProcess[]>([
    proc({ id: "dev_1", command: "first", state: "stopped", stopped: true, exit_code: 0, started_at: 3_000 }),
    proc({ id: "dev_2", command: "second", state: "stopped", stopped: true, exit_code: 0, started_at: 2_000 }),
    proc({ id: "dev_3", command: "third", state: "stopped", stopped: true, exit_code: 0, started_at: 1_000 }),
  ]);

  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(
    () => (
      <BackgroundPanel
        processes={fakeResource(list)}
        onStop={async () => {}}
        onDelete={async (id) => {
          // The agent restarted this one mid-clear, so the service refuses to
          // forget it. The records after it still have to go.
          if (id === "dev_2") throw new DisplayError("进程仍在运行");
          deleted.push(id);
          setList((prev) => prev.filter((p) => p.id !== id));
        }}
        onRetry={() => {}}
      />
    ),
    host,
  );

  const clearBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("清除已结束"));
  expect(clearBtn).toBeDefined();
  clearBtn!.click();

  await vi.waitFor(() => expect(deleted).toEqual(["dev_1", "dev_3"]));
  expect(host.querySelectorAll("li")).toHaveLength(1);
  expect(rowOf(host, "second").textContent).toContain("进程仍在运行");
  // One line for the batch: how many went, how many stayed, and why.
  await vi.waitFor(() =>
    expect(host.querySelector("p.text-xs")?.textContent).toBe("已清除 2/3 条 · 进程仍在运行"),
  );
});
