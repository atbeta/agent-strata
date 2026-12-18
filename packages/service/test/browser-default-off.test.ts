import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startService } from "../src/index";

/**
 * The browser plugin is a first-release capability for readers who know where
 * the switch is: it stays off on a fresh install, and turning it on is the
 * reader's choice that survives a restart. Disabling it later must stick too.
 */

interface PluginRow {
  id: string;
  state: string;
  default?: string;
}

let desktop: string | undefined;

afterEach(() => {
  if (desktop) rmSync(desktop, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  desktop = undefined;
});

async function rows(base: string): Promise<PluginRow[]> {
  const body = (await (await fetch(`${base}/plugins`)).json()) as { plugins: PluginRow[] };
  return body.plugins;
}

async function untilPlugin(base: string, state: string, timeoutMs = 5000): Promise<PluginRow | undefined> {
  const deadline = Date.now() + timeoutMs;
  let row: PluginRow | undefined;
  while (Date.now() < deadline) {
    row = (await rows(base)).find((candidate) => candidate.id === "browser");
    if (row?.state === state) return row;
    await Bun.sleep(40);
  }
  return row;
}

async function lifecycle(base: string, action: "enable" | "disable"): Promise<void> {
  const res = await fetch(`${base}/plugins/browser/lifecycle`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action }),
  });
  expect(res.status).toBe(200);
}

test("the browser plugin ships off, remembers an opt-in, and remembers turning it off again", async () => {
  desktop = mkdtempSync(join(tmpdir(), "strata-browser-default-off-"));
  let svc = startService({ db: ":memory:", port: 0, desktopDir: desktop });
  let base = `http://127.0.0.1:${svc.port}`;
  try {
    const first = await untilPlugin(base, "disabled");
    expect(first?.default).toBe("disabled");
    const tools = (await (await fetch(`${base}/plugins/tools`)).json()) as { tools: { name: string }[] };
    expect(tools.tools.some((tool) => tool.name.startsWith("browser_"))).toBe(false);

    await lifecycle(base, "enable");
    expect((await untilPlugin(base, "running"))?.state).toBe("running");

    svc.stop();
    svc = startService({ db: ":memory:", port: 0, desktopDir: desktop });
    base = `http://127.0.0.1:${svc.port}`;
    expect((await untilPlugin(base, "running"))?.state).toBe("running");

    await lifecycle(base, "disable");
    expect((await untilPlugin(base, "disabled"))?.state).toBe("disabled");

    svc.stop();
    svc = startService({ db: ":memory:", port: 0, desktopDir: desktop });
    base = `http://127.0.0.1:${svc.port}`;
    expect((await untilPlugin(base, "disabled"))?.state).toBe("disabled");
    const after = (await (await fetch(`${base}/plugins/tools`)).json()) as { tools: { name: string }[] };
    expect(after.tools.some((tool) => tool.name.startsWith("browser_"))).toBe(false);
  } finally {
    svc.stop();
  }
}, 60_000);
