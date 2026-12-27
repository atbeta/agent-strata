import { afterEach, expect, test, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import {
  closeTerminal,
  listDevProcesses,
  listSchedules,
  listTerminals,
  readHead,
  terminalSocket,
} from "../api";
import { onWebLock } from "../web-auth";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

test("desktop session reads, plugins and sockets share the shell address and token", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  vi.mocked(invoke).mockImplementation(async (cmd) => {
    if (cmd === "service_url") return "http://127.0.0.1:8172/";
    if (cmd === "api_token") return "test token";
    throw new Error(cmd);
  });
  const requests: Request[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    requests.push(new Request(url, init));
    return Response.json({ events: [{ seq: 1 }], processes: [] });
  });
  const [, , socket] = await Promise.all([
    readHead("a b"),
    listDevProcesses("a b"),
    terminalSocket("a b", "t/1"),
  ]);
  expect(requests.map((r) => r.url).sort()).toEqual([
    "http://127.0.0.1:8172/events?session_id=a%20b&order=desc&limit=1",
    "http://127.0.0.1:8172/plugins/dev/processes?session=a%20b",
  ]);
  for (const req of requests) expect(req.headers.get("authorization")).toBe("Bearer test token");
  expect(socket).toBe("ws://127.0.0.1:8172/plugins/terminal/terminals/t%2F1/connect?session=a+b&token=test+token");
  expect(invoke).toHaveBeenCalledTimes(2);
});

test("a missing optional plugin empties lists but keeps mutation errors", async () => {
  vi.stubGlobal("fetch", async () => Response.json({ error: "absent", code: "missing" }, { status: 404 }));
  expect(await listTerminals("s")).toEqual({ sessions: [], shells: [] });
  expect(await listDevProcesses("s")).toEqual({ processes: [] });
  expect(await listSchedules()).toEqual({ schedules: [], runs: [] });
  await expect(closeTerminal("s", "t")).rejects.toMatchObject({ status: 404, code: "missing", message: "absent" });
});

test("expired web login still locks the page and surfaces the failed plugin read", async () => {
  const lock = vi.fn();
  const off = onWebLock(lock);
  try {
    vi.stubGlobal("fetch", async () => Response.json({ error: "login" }, { status: 401 }));
    await expect(listDevProcesses("s")).rejects.toMatchObject({ status: 401 });
    await vi.waitFor(() => expect(lock).toHaveBeenCalledOnce());
  } finally {
    off();
  }
});
