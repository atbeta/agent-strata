import { afterEach, expect, test, vi } from "vitest";
import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { BackendSettings } from "./backend-settings";
import { t } from "./i18n";
import type { ConnectionsCtl } from "./use-connections";
import type { Connection } from "./api";

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

function ctl(connections: Connection[]) {
  const [connUrl, setConnUrl] = createSignal("");
  const resource = Object.assign(() => ({ connections }), { latest: { connections }, error: undefined });
  return {
    ctl: {
      conns: resource,
      attempts: () => [],
      connKind: () => "opencode",
      setConnKind: () => {},
      connUrl,
      setConnUrl,
      connName: () => "",
      setConnName: () => {},
      connUser: () => "",
      setConnUser: () => {},
      connPass: () => "",
      setConnPass: () => {},
      connCmd: () => "",
      setConnCmd: () => {},
      connErr: () => "",
      connecting: () => false,
      connect: async () => true,
      disconnect: async () => {},
      forget: () => {},
      chooseNewConn: () => {},
      newSessionConnection: () => connections[0]?.id,
    } as unknown as ConnectionsCtl,
    setConnUrl,
  };
}

const engine: Connection = {
  id: "eng",
  backend: "opencode",
  baseUrl: "http://127.0.0.1:4096",
  placement: "embed",
  tier: "local",
  plugins: true,
};
const remote: Connection = {
  id: "rem",
  backend: "opencode",
  baseUrl: "http://192.168.5.101:14198",
  placement: "external",
  tier: "remote",
  plugins: false,
};
const localServer: Connection = {
  id: "loc",
  backend: "opencode",
  baseUrl: "http://127.0.0.1:5555",
  placement: "external",
  tier: "local",
  plugins: true,
};

function launchIs(launch: unknown) {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) =>
    String(input).includes("/desktop/opencode") ? Response.json(launch) : Response.json([]),
  );
}

const running = {
  mode: "embed",
  apiVersion: "v1",
  state: "running",
  runtime: { source: "path", bin: "/opt/homebrew/bin/opencode", version: "1.14.2" },
};

async function openEngineConfig(host: HTMLElement) {
  const btn = await vi.waitFor(() => {
    const found = [...host.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")].find((b) =>
      b.textContent?.includes(t("settings.engine.configure")),
    );
    expect(found).toBeTruthy();
    return found!;
  });
  btn.click();
  return btn;
}

async function openAddForm(host: HTMLElement) {
  const btn = await vi.waitFor(() => {
    const found = [...host.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")].find((b) =>
      b.textContent?.includes(t("settings.backends.add")),
    );
    expect(found).toBeTruthy();
    return found!;
  });
  btn.click();
  return btn;
}

test("managed OpenCode and external servers share one unified list without empty-server confusion", async () => {
  launchIs(running);
  const { ctl: c } = ctl([engine, remote, localServer]);
  const host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(() => <BackendSettings conns={c} />, host);
  await vi.waitFor(() => expect(host.textContent).toContain(t("settings.opencode.state.running")));

  // Unified list carries the managed badge alongside external tiers
  expect(host.textContent).toContain(t("settings.backends.list"));
  expect(host.textContent).toContain(t("settings.engine.managedBadge"));
  expect(host.textContent).toContain("1.14.2");
  expect(host.textContent).toContain(t("connect.tier.remote"));
  expect(host.textContent).toContain(t("connect.tier.local"));
  // Managed engine is not duplicated as an external URL row
  expect(host.textContent).not.toContain("127.0.0.1:4096");
  // Exactly one missing-plugin line (remote server only)
  const missingLines = host.textContent!.split(t("settings.backends.pluginsMissing")).length - 1;
  expect(missingLines).toBe(1);
  // Add form stays folded until requested
  expect(host.querySelector("#connect-url")).toBeNull();
  // Engine lifecycle details stay folded until Configure is clicked
  expect(host.querySelector(`[aria-label="${t("settings.opencode.mode")}"]`)).toBeNull();
  expect(host.textContent).toContain(t("settings.opencode.restart"));
});

test("switching protocol version inside Configure saves v2 and shows restart notice only after change", async () => {
  let current = { ...running };
  let saved: Record<string, unknown> | undefined;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!String(input).includes("/desktop/opencode")) return Response.json([]);
    if (init?.method === "PUT") {
      saved = JSON.parse(String(init.body)) as Record<string, unknown>;
      current = { ...current, apiVersion: "v2" };
      return Response.json({ mode: "embed", apiVersion: "v2", applied: "next-launch" });
    }
    return Response.json(current);
  });
  const { ctl: c } = ctl([engine]);
  const host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(() => <BackendSettings conns={c} />, host);
  await vi.waitFor(() => expect(host.textContent).toContain(t("settings.opencode.state.running")));
  await openEngineConfig(host);

  expect(host.textContent).not.toContain(t("settings.opencode.restartRequired"));
  expect(host.textContent).not.toContain(t("settings.opencode.apply"));

  const v2 = await vi.waitFor(() => {
    const found = [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((b) => b.textContent === "v2");
    expect(found).toBeTruthy();
    return found!;
  });
  v2.click();
  await vi.waitFor(() => expect(saved).toEqual({ mode: "embed", apiVersion: "v2" }));
  expect(host.textContent).toContain(t("settings.opencode.restartRequired"));
});

test("the executable path stays folded behind Configure until asked for", async () => {
  launchIs(running);
  const { ctl: c } = ctl([engine]);
  const host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(() => <BackendSettings conns={c} />, host);
  await vi.waitFor(() => expect(host.textContent).toContain("1.14.2"));
  expect(host.textContent).not.toContain("/opt/homebrew/bin/opencode");

  const fold = await openEngineConfig(host);
  await vi.waitFor(() => expect(host.textContent).toContain("/opt/homebrew/bin/opencode"));
  expect(fold.getAttribute("aria-expanded")).toBe("true");
});

test("a missing executable auto-expands the managed engine config", async () => {
  launchIs({ mode: "embed", state: "missing", runtime: { source: "missing" } });
  const { ctl: c } = ctl([]);
  const host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(() => <BackendSettings conns={c} />, host);
  await vi.waitFor(() => expect(host.textContent).toContain(t("settings.opencode.chooseBin")));
  expect(host.textContent).toContain(t("settings.opencode.missing"));
});

test("a local server the probe found without the plugin says so, though it is this machine", async () => {
  launchIs(running);
  const bare: Connection = { ...localServer, plugins: false };
  const { ctl: c } = ctl([engine, bare]);
  const host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(() => <BackendSettings conns={c} />, host);
  await vi.waitFor(() => expect(host.textContent).toContain("127.0.0.1:5555"));
  expect(host.textContent).not.toContain(t("connect.tier.remote"));
  expect(host.textContent).toContain(t("settings.backends.pluginsMissing"));
});

test("an engine switched off stays quiet in the list with no start or restart button", async () => {
  launchIs({ mode: "external", state: "external" });
  const { ctl: c } = ctl([remote]);
  const host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(() => <BackendSettings conns={c} />, host);
  await vi.waitFor(() => expect(host.textContent).toContain(t("settings.opencode.state.external")));
  const buttons = [...host.querySelectorAll("button")].map((b) => b.textContent?.trim());
  expect(buttons).not.toContain(t("settings.opencode.start"));
  expect(buttons).not.toContain(t("settings.opencode.restart"));
  await openEngineConfig(host);
  expect(host.textContent).toContain(t("settings.opencode.modeOff"));
});

test("an engine that should be running but is stopped shows its state and a Start action", async () => {
  launchIs({ mode: "embed", state: "stopped" });
  const { ctl: c } = ctl([remote]);
  const host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(() => <BackendSettings conns={c} />, host);
  await vi.waitFor(() => expect(host.textContent).toContain(t("settings.opencode.state.stopped")));
  expect(host.textContent).toContain(t("settings.opencode.start"));
});

test("a remote server the probe found the plugin tools on carries no warning line", async () => {
  launchIs(running);
  const capableRemote: Connection = { ...remote, plugins: true };
  const { ctl: c } = ctl([engine, capableRemote]);
  const host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(() => <BackendSettings conns={c} />, host);
  await vi.waitFor(() => expect(host.textContent).toContain(t("connect.tier.remote")));
  expect(host.textContent).not.toContain(t("settings.backends.pluginsMissing"));
});

test("the add form opens on demand and warns about a remote address before connecting", async () => {
  launchIs(running);
  const { ctl: c, setConnUrl } = ctl([engine]);
  const host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(() => <BackendSettings conns={c} />, host);
  await vi.waitFor(() => expect(host.textContent).toContain(t("settings.opencode.state.running")));
  expect(host.querySelector("#connect-url")).toBeNull();

  await openAddForm(host);
  await vi.waitFor(() => expect(host.querySelector("#connect-url")).not.toBeNull());
  expect(host.textContent).not.toContain(t("connect.remoteNotice"));
  setConnUrl("http://192.168.5.101:14198");
  await vi.waitFor(() => expect(host.textContent).toContain(t("connect.remoteNotice")));
  setConnUrl("http://127.0.0.1:4096");
  await vi.waitFor(() => expect(host.textContent).not.toContain(t("connect.remoteNotice")));
});

async function authFold(conns: ConnectionsCtl) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(() => <BackendSettings conns={conns} />, host);
  await vi.waitFor(() => expect(host.textContent).toContain(t("settings.opencode.state.running")));
  await openAddForm(host);
  const fold = await vi.waitFor(() => {
    const found = [...host.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")].find((b) =>
      b.textContent?.includes(t("connect.form.auth")),
    );
    expect(found).toBeTruthy();
    return found!;
  });
  return { fold, host };
}

test("the access pair is folded away inside the add form, and says what it is not once asked for", async () => {
  launchIs(running);
  const { ctl: c } = ctl([engine]);
  const { fold, host } = await authFold(c);
  expect(fold.getAttribute("aria-expanded")).toBe("false");
  expect(host.textContent).not.toContain(t("connect.form.authHint"));
  expect(host.querySelector("#connect-user")).toBeNull();
  expect(host.querySelector("#connect-pass")).toBeNull();
  fold.click();
  await vi.waitFor(() => expect(host.querySelector("#connect-user")).not.toBeNull());
  expect(host.querySelector("#connect-pass")).not.toBeNull();
  expect(host.textContent).toContain(t("connect.form.authHint"));
  expect(fold.getAttribute("aria-expanded")).toBe("true");
});

test("a pair that is filled in says so on the fold instead of hiding", async () => {
  launchIs(running);
  const base = ctl([engine]);
  const { fold, host } = await authFold({ ...base.ctl, connUser: () => "someone" } as unknown as ConnectionsCtl);
  expect(fold.textContent).toContain(t("connect.form.authFilled"));
  expect(host.querySelector("#connect-user")).toBeNull();
});
