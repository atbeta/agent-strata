import { afterEach, expect, test, vi } from "vitest";
import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { LOCALE_TAG, locale, setLocale, t } from "./i18n";
import { ConnectionsFooter, type ConnectionsCtl, type ManualSync } from "./use-connections";

let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
  location.hash = "";
});

function mountFooter(
  opts: {
    connected?: boolean;
    phase?: "connected" | "idle" | "failed" | "attaching";
    list?: Array<{ id: string; backend: string; baseUrl: string; name?: string; tier?: "local" | "remote" }>;
    ticks?: Map<string, { done: number; total: number }>;
    lastPullAt?: number;
  } = {},
) {
  const [manualSync, setManualSync] = createSignal<ManualSync>();
  const [ticks, setTicks] = createSignal(opts.ticks ?? new Map<string, { done: number; total: number }>());
  const syncNow = vi.fn();
  const connected = opts.connected ?? true;
  const rows =
    opts.list ?? [{ id: "opencode:a", backend: "opencode", baseUrl: "http://127.0.0.1:4096" }];
  const connections = Object.assign(
    () => ({
      connections: connected ? rows.map((r) => ({ ...r, capabilities: {} })) : [],
      attempts: [],
    }),
    { error: undefined },
  );
  const conns = {
    conns: connections,
    phase: () => opts.phase ?? (connected ? "connected" : "idle"),
    connected: () => connected,
    connErr: () => "",
    syncShown: () => true,
    syncTicks: ticks,
    manualSync,
    lastPullAt: () => opts.lastPullAt,
    syncNow,
  } as unknown as ConnectionsCtl;
  const host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(() => <ConnectionsFooter conns={conns} />, host);
  const trigger = () => host.querySelector<HTMLButtonElement>("[data-footer-status]")!;
  const syncBtn = () => document.querySelector<HTMLButtonElement>("[data-footer-sync]")!;
  const manageBtn = () => document.querySelector<HTMLButtonElement>("[data-footer-manage]")!;
  const offlineBtn = () => host.querySelector<HTMLButtonElement>("[data-footer-offline]")!;
  const gearBtn = () => host.querySelector<HTMLButtonElement>(`button[aria-label="${t("settings.open")}"]`)!;
  return { host, trigger, syncBtn, manageBtn, offlineBtn, gearBtn, syncNow, setManualSync, setTicks };
}

test("the connection status opens a popover with host details, explicit sync, and manage connections", async () => {
  const { trigger, syncBtn, manageBtn, syncNow } = mountFooter();
  expect(trigger()).toBeTruthy();
  expect(trigger().textContent).toContain("OpenCode");
  expect(trigger().getAttribute("aria-busy")).toBe("false");

  trigger().click();
  await vi.waitFor(() => expect(syncBtn()).toBeTruthy());

  expect(document.body.textContent).toContain("127.0.0.1:4096");
  expect(syncBtn().getAttribute("aria-busy")).toBe("false");
  expect(syncBtn().getAttribute("aria-label")).toBe(t("sidebar.sync.now"));

  syncBtn().click();
  expect(syncNow).toHaveBeenCalledTimes(1);

  manageBtn().click();
  expect(location.hash).toBe("#/settings/backends");
});

test("the sync offer names when the last sync was, in the window's language rather than the system's", async () => {
  const today = new Date();
  const at = new Date(today.getFullYear(), today.getMonth(), today.getDate(), 9, 5).getTime();
  const was = locale();
  try {
    for (const next of ["en", "zh"] as const) {
      setLocale(next);
      const { trigger, syncBtn } = mountFooter({ lastPullAt: at });
      trigger().click();
      await vi.waitFor(() => expect(syncBtn()).toBeTruthy());
      const time = new Intl.DateTimeFormat(LOCALE_TAG[next], { hour: "2-digit", minute: "2-digit" }).format(at);
      expect(syncBtn().getAttribute("aria-label")).toBe(`${t("sidebar.sync.now")} · ${t("sidebar.sync.last", { time })}`);
      expect(syncBtn().textContent).toContain(time);
      dispose?.();
      dispose = undefined;
      document.body.innerHTML = "";
    }
  } finally {
    setLocale(was);
  }
});

test("a sync the reader asked for spins at once and then says what it found", async () => {
  const { trigger, syncBtn, setManualSync } = mountFooter();
  trigger().click();
  await vi.waitFor(() => expect(syncBtn()).toBeTruthy());

  setManualSync({ phase: "running" });
  expect(trigger().getAttribute("aria-busy")).toBe("true");
  expect(syncBtn().getAttribute("aria-busy")).toBe("true");
  expect(syncBtn().getAttribute("aria-label")).toBe(t("sidebar.sync.busy"));

  setManualSync({ phase: "done", imported: 3 });
  expect(trigger().getAttribute("aria-busy")).toBe("false");
  expect(syncBtn().getAttribute("aria-busy")).toBe("false");
  expect(syncBtn().getAttribute("aria-label")).toBe(t("sidebar.sync.done", { count: 3 }));

  setManualSync({ phase: "done", imported: 0 });
  expect(syncBtn().getAttribute("aria-label")).toBe(t("sidebar.sync.upToDate"));

  setManualSync({ phase: "failed" });
  expect(syncBtn().getAttribute("aria-label")).toBe(t("sidebar.sync.failed"));
});

test("an announced sync spins and shows its progress instead", async () => {
  const { trigger, syncBtn, setTicks } = mountFooter();
  trigger().click();
  await vi.waitFor(() => expect(syncBtn()).toBeTruthy());

  setTicks(new Map([["opencode:a", { done: 2, total: 9 }]]));
  expect(trigger().getAttribute("aria-busy")).toBe("true");
  expect(syncBtn().getAttribute("aria-busy")).toBe("true");
  expect(syncBtn().getAttribute("aria-label")).toBe(t("sidebar.sync.progress", { done: 2, total: 9 }));
});

test("the settings gear opens settings home rather than backends, and offline status opens backends", () => {
  const { gearBtn, offlineBtn } = mountFooter({ connected: false, phase: "idle" });
  gearBtn().click();
  expect(location.hash).toBe("#/settings");

  offlineBtn().click();
  expect(location.hash).toBe("#/settings/backends");
});

test("multiple connections stay compact in the footer and list every host in the popover", async () => {
  const { trigger, manageBtn } = mountFooter({
    list: [
      { id: "opencode:a", backend: "opencode", baseUrl: "http://127.0.0.1:4096" },
      { id: "opencode:b", backend: "opencode", baseUrl: "https://remote.example:4096", name: "Studio", tier: "remote" },
    ],
  });
  expect(trigger().textContent).toContain("OpenCode");
  expect(trigger().textContent).toContain("+1");

  trigger().click();
  await vi.waitFor(() => expect(manageBtn()).toBeTruthy());
  expect(document.body.textContent).toContain("127.0.0.1:4096");
  expect(document.body.textContent).toContain("Studio");
  expect(document.body.textContent).toContain("remote.example:4096");
});
