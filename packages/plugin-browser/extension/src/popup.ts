import type { WireGrant } from "../../src/protocol";

interface Status {
  connected: boolean;
  connecting: boolean;
  paired: boolean;
  server: string;
  lastError: string;
  extensionVersion: string;
  accessMode: "strict" | "shared";
  grants: WireGrant[];
}

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const zh = () => (navigator.language || "").toLowerCase().startsWith("zh");
const t = (zhText: string, enText: string) => (zh() ? zhText : enText);

let status: Status = {
  connected: false,
  connecting: false,
  paired: false,
  server: "",
  lastError: "",
  extensionVersion: "",
  accessMode: "strict",
  grants: [],
};
let busy = false;
let statusTimer: ReturnType<typeof setInterval> | undefined;

function h<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function show(el: HTMLElement, visible: boolean): void {
  el.hidden = !visible;
}

function setError(id: string, text: string): void {
  const node = $(id);
  node.textContent = text;
  show(node, text.length > 0);
}

function refresh(): void {
  const s = status;
  $("version").textContent = `v${s.extensionVersion}`;
  const dot = $("dot");
  dot.className = `dot${s.connected ? " on" : s.paired || s.connecting ? " warn" : ""}`;
  $("status").textContent = s.connected
    ? t(`已连接 · ${s.server}`, `Connected · ${s.server}`)
    : s.connecting
      ? t("正在连接 Strata…", "Connecting to Strata…")
      : s.paired
        ? t("已配对，尚未连接——请打开 Strata 桌面端。", "Paired, not connected — is the Strata desktop app running?")
        : t("尚未配对", "Not paired yet");
  setError("error", s.lastError || "");

  show($("pair-section"), !s.connected);
  show($("paired-section"), s.paired);
  const shared = s.accessMode === "shared";
  $("mode-label").textContent = shared
    ? t("已共享所有普通标签页", "All normal tabs are shared")
    : t("仅可使用手动移交的标签页", "Only tabs you hand over are usable");
  const toggle = $("toggle-mode");
  toggle.textContent = shared ? t("改为逐页移交", "Switch to hand-off only") : t("共享所有标签页", "Share all tabs");
  show(toggle, s.connected);
  show($("grant-current"), !shared);
  if (!s.connected) {
    const server = $<HTMLInputElement>("server");
    if (!busy && document.activeElement !== server && s.server) server.value = s.server;
  }

  const list = $("grants");
  list.replaceChildren();
  for (const grant of s.grants) {
    const li = h("li");
    const title = h("div", "grant-title", grant.title || t("（无标题）", "(untitled)"));
    if (grant.status !== "active") {
      title.append(h("span", "badge warn", t("已暂停", "paused")));
    }
    const meta = h("div", "grant-meta", grant.url);
    const stop = h("button", "danger", t("停止并释放", "Stop & release"));
    stop.addEventListener("click", () => void action({ type: "stop-tab", tabId: grant.tabId }));
    li.append(title, meta, stop);
    list.append(li);
  }
  show($("no-grants"), s.grants.length === 0);
}

async function reload(): Promise<void> {
  try {
    const next = (await chrome.runtime.sendMessage({ type: "status" })) as Status;
    if (next) status = next;
  } catch (error) {
    status.lastError = error instanceof Error ? error.message : String(error);
  }
  refresh();
}

async function action(message: Record<string, unknown>): Promise<unknown> {
  try {
    const result = (await chrome.runtime.sendMessage(message)) as { ok?: boolean; error?: string };
    if (result && result.ok === false) setError("action-error", result.error || t("操作失败。", "The action failed."));
    else setError("action-error", "");
    await reload();
    return result;
  } catch (error) {
    setError("action-error", error instanceof Error ? error.message : String(error));
    return undefined;
  }
}

$("pair").addEventListener("click", () => {
  void (async () => {
    busy = true;
    $<HTMLButtonElement>("pair").disabled = true;
    setError("error", "");
    try {
      const result = (await chrome.runtime.sendMessage({
        type: "pair",
        server: $<HTMLInputElement>("server").value,
        code: $<HTMLInputElement>("code").value,
      })) as { ok?: boolean; error?: string };
      if (result && result.ok === false) setError("error", result.error || t("配对失败。", "Pairing failed."));
      else $<HTMLInputElement>("code").value = "";
    } finally {
      busy = false;
      $<HTMLButtonElement>("pair").disabled = false;
      await reload();
    }
  })();
});

$("grant-current").addEventListener("click", () => {
  void (async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (typeof tab?.id !== "number") return;
    const result = (await action({ type: "grant", tabId: tab.id })) as { ok?: boolean } | undefined;
    if (result && result.ok !== false) window.close();
  })();
});

$("toggle-mode").addEventListener("click", () =>
  void action({ type: "set-mode", mode: status.accessMode === "shared" ? "strict" : "shared" }),
);
$("stop-all").addEventListener("click", () => void action({ type: "stop-all" }));
$("forget").addEventListener("click", () => void action({ type: "forget" }));

void reload();
statusTimer = setInterval(() => void reload(), 700);
window.addEventListener("unload", () => {
  if (statusTimer !== undefined) clearInterval(statusTimer);
});
