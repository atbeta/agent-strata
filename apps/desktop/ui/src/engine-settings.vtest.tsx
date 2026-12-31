import { afterEach, describe, expect, test, vi } from "vitest";
import { render } from "solid-js/web";
import type { OpencodeLaunch } from "./api";
import { setLocale } from "./i18n";
import type { ConnectionsCtl } from "./use-connections";

const mocks = vi.hoisted(() => ({
  desktop: true,
  launch: {
    mode: "embed",
    apiVersion: "v1",
    state: "running",
    url: "http://127.0.0.1:4096",
    runtime: {
      source: "path",
      bin: "/usr/local/bin/opencode",
      version: "1.18.29-h3",
      checked_at: 1_700_000_000,
    },
  } as OpencodeLaunch,
}));

vi.mock("./shell", () => ({
  inDesktopShell: () => mocks.desktop,
}));

vi.mock("./api", () => ({
  readOpencodeLaunch: async () => mocks.launch,
  saveOpencodeMode: async () => {},
}));

import { ManagedEngineRow } from "./engine-settings";

let dispose: (() => void) | undefined;
const flush = () => new Promise((r) => setTimeout(r, 15));

function fakeConns(): ConnectionsCtl {
  const conns = Object.assign(() => ({ connections: [], attempts: [] }), {
    error: undefined,
    loading: false,
  });
  return {
    conns,
    refetchConns: () => {},
    newSessionConnection: () => undefined,
    chooseNewConn: () => {},
  } as unknown as ConnectionsCtl;
}

afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
  mocks.desktop = true;
  mocks.launch = {
    mode: "embed",
    apiVersion: "v1",
    state: "running",
    url: "http://127.0.0.1:4096",
    runtime: {
      source: "path",
      bin: "/usr/local/bin/opencode",
      version: "1.18.29-h3",
      checked_at: 1_700_000_000,
    },
  };
});

describe("ManagedEngineRow compatibility matrix", () => {
  test("verified enterprise patch suffix (1.18.29-h3) renders cleanly without any compatibility warning", async () => {
    setLocale("zh");
    const host = document.createElement("div");
    document.body.appendChild(host);
    dispose = render(() => <ManagedEngineRow conns={fakeConns()} />, host);
    await flush();

    expect(host.textContent).toContain("v1.18.29-h3");
    expect(host.textContent).not.toContain("低于已验证基线");
  });

  test("outdated OpenCode version shows a non-blocking baseline upgrade recommendation while keeping controls enabled", async () => {
    setLocale("zh");
    mocks.launch = {
      ...mocks.launch,
      runtime: {
        source: "path",
        bin: "/usr/local/bin/opencode",
        version: "1.18.20",
        checked_at: 1_700_000_000,
      },
    };
    const host = document.createElement("div");
    document.body.appendChild(host);
    dispose = render(() => <ManagedEngineRow conns={fakeConns()} />, host);
    await flush();

    expect(host.textContent).toContain("当前 OpenCode v1.18.20 低于已验证基线（建议升级至 v1.18.29 或更高版本）。");
    const restartBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("重启"));
    expect(restartBtn).toBeTruthy();
    expect(restartBtn?.disabled).toBe(false);
    const configBtn = [...host.querySelectorAll("button")].find((b) =>
      b.getAttribute("aria-expanded") !== null,
    );
    expect(configBtn?.getAttribute("aria-expanded")).toBe("false");
  });
});
