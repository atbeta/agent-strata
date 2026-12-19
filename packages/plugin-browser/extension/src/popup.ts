import { isHttpUrl, type WireGrant } from "../../src/protocol";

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

interface ActiveTabState {
  tabId?: number;
  windowId?: number;
  title: string;
  url: string;
  favIconUrl?: string;
  grantable: boolean;
}

const SVG_NS = "http://www.w3.org/2000/svg";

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
let activeTab: ActiveTabState = { title: "", url: "", grantable: false };
let tabFavicons = new Map<number, string>();
let busy = false;
let showRepair = false;
let forgetArmed = false;
let forgetTimer: ReturnType<typeof setTimeout> | undefined;
let statusTimer: ReturnType<typeof setInterval> | undefined;
let lastGrantsSignature = "";
let lastCurrentIconKey: string | null = null;

function h<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function show(el: HTMLElement, visible: boolean): void {
  el.hidden = !visible;
}

function safeFaviconUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  if (raw.startsWith("https://") || raw.startsWith("http://") || raw.startsWith("data:image/")) return raw;
  return undefined;
}

function createGlobeSvg(className: string): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", className);
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2.1");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");

  const circle = document.createElementNS(SVG_NS, "circle");
  circle.setAttribute("cx", "12");
  circle.setAttribute("cy", "12");
  circle.setAttribute("r", "10");

  const meridian = document.createElementNS(SVG_NS, "path");
  meridian.setAttribute("d", "M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20");

  const equator = document.createElementNS(SVG_NS, "path");
  equator.setAttribute("d", "M2 12h20");

  svg.append(circle, meridian, equator);
  return svg;
}

function createCloseSvg(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "ico ico-xs");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.6");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");

  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", "M4.2 4.2 11.8 11.8M11.8 4.2 4.2 11.8");
  svg.append(path);
  return svg;
}

function renderTabIcon(container: HTMLElement, favIconUrl: string | undefined): void {
  const safe = safeFaviconUrl(favIconUrl);
  container.replaceChildren();
  if (!safe) {
    container.append(createGlobeSvg("ico ico-sm"));
    return;
  }
  const img = document.createElement("img");
  img.className = "tab-favicon";
  img.alt = "";
  img.src = safe;
  img.addEventListener("error", () => {
    container.replaceChildren(createGlobeSvg("ico ico-sm"));
  });
  container.append(img);
}

function compactUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    const path = parsed.pathname === "/" ? "" : parsed.pathname;
    return `${parsed.host}${path}`;
  } catch {
    return raw;
  }
}

function setAlert(id: string, text: string): void {
  const box = $(id);
  const label = $(`${id}-text`);
  label.textContent = text;
  show(box, text.length > 0);
}

function resetForgetConfirm(): void {
  forgetArmed = false;
  if (forgetTimer !== undefined) {
    clearTimeout(forgetTimer);
    forgetTimer = undefined;
  }
  const btn = $("forget");
  btn.classList.remove("is-confirming");
  btn.textContent = t("解除配对", "Unpair");
}

function applyStaticLocale(): void {
  document.documentElement.lang = zh() ? "zh-CN" : "en";
  $("pair-title").textContent = t("连接到 Agent", "Connect to Agent");
  $("pair-hint").textContent = t(
    "在桌面应用的「设置 → 插件 → Chrome 浏览器」中启用插件并生成一次性配对码。",
    "Enable the Chrome plugin in desktop Settings → Plugins → Chrome Browser to generate a one-time pairing code.",
  );
  $("code-label").textContent = t("配对码", "Pairing code");
  $("server-label").textContent = t("服务地址", "Service address");
  $("pair-btn-label").textContent = t("配对连接", "Pair with Agent");
  $("mode-heading").textContent = t("访问模式", "Access mode");
  $("mode-strict").textContent = t("逐页移交", "Handoff only");
  $("mode-shared").textContent = t("共享全部标签页", "Share all tabs");
  $("grant-current-label").textContent = t("授权当前标签页", "Hand over this tab");
  $("grants-heading").textContent = t("已授权的页面", "Authorized pages");
  $("empty-title").textContent = t("还没有页面交给 Agent", "No pages handed over yet");
  $("empty-desc").textContent = t(
    "点击上方按钮，或在网页右键菜单中选择「交给 Agent」。",
    "Use the button above or right-click a page and choose “Hand to Agent”.",
  );
  $("stop-all-label").textContent = t("全部停止", "Stop all");
  $("stop-hint").textContent = t(
    "「全部停止」立即收回 Chrome 控制权，已打开的标签页保留。",
    "“Stop all” revokes browser control immediately; open tabs stay intact.",
  );
  resetForgetConfirm();
}

function renderStatusHeader(): void {
  const s = status;
  $("version").textContent = s.extensionVersion ? `v${s.extensionVersion}` : "";

  const pill = $("status-pill");
  const statusText = $("status");
  pill.className = "status-pill";
  if (s.connected) {
    pill.classList.add("is-connected");
    statusText.textContent = t("已连接", "Connected");
  } else if (s.connecting) {
    pill.classList.add("is-warn", "is-connecting");
    statusText.textContent = t("连接中…", "Connecting…");
  } else if (s.paired) {
    pill.classList.add("is-warn");
    statusText.textContent = t("未连接", "Offline");
  } else {
    statusText.textContent = t("未配对", "Unpaired");
  }

  const showAddr = (s.connected || s.paired) && s.server.length > 0;
  show($("server-line"), showAddr);
  if (showAddr) $("server-addr").textContent = s.server;
}

function renderCurrentTabCard(shared: boolean): void {
  const s = status;
  const activeGrant = activeTab.tabId !== undefined ? s.grants.find((g) => g.tabId === activeTab.tabId) : undefined;
  // When the active tab is already granted it sits highlighted at the top of
  // the authorized list below, so only show this card when it is not granted yet.
  const shouldShow = s.connected && !activeGrant && (!shared || activeTab.grantable);
  show($("current-tab-card"), shouldShow);
  if (!shouldShow) return;

  const iconKey = activeTab.favIconUrl ?? "";
  if (iconKey !== lastCurrentIconKey) {
    lastCurrentIconKey = iconKey;
    renderTabIcon($("current-tab-icon"), activeTab.favIconUrl);
  }

  $("current-tab-title").textContent = activeTab.title || t("（无标题标签页）", "(untitled tab)");
  $("current-tab-url").textContent = activeTab.url ? compactUrl(activeTab.url) : t("当前窗口无活动网页", "No active web page");

  const grantBtn = $<HTMLButtonElement>("grant-current");
  const note = $("current-tab-note");

  if (activeTab.grantable) {
    show(grantBtn, true);
    grantBtn.disabled = false;
    $("grant-current-label").textContent = shared
      ? t("重新授权当前标签页", "Re-authorize this tab")
      : t("授权当前标签页", "Hand over this tab");
    show(note, false);
  } else {
    show(grantBtn, false);
    note.textContent = t(
      "此页面不受支持（仅支持普通 http/https 网页标签页）。",
      "This page cannot be handed over (only ordinary http/https tabs are supported).",
    );
    show(note, true);
  }
}

function sortGrants(grants: WireGrant[]): WireGrant[] {
  const rank = (g: WireGrant): number => {
    if (g.tabId === activeTab.tabId) return 0;
    if (g.status !== "active") return 1;
    if (g.createdBy !== "shared") return 2;
    return 3;
  };
  return [...grants].sort((a, b) => rank(a) - rank(b) || b.lastUsedAt - a.lastUsedAt);
}

function renderGrantsList(): void {
  const s = status;
  const sorted = sortGrants(s.grants);
  $("grants-count").textContent = String(sorted.length);
  show($("no-grants"), sorted.length === 0);

  const signature = JSON.stringify({
    activeTabId: activeTab.tabId ?? null,
    items: sorted.map((g) => [g.tabId, g.title, g.url, g.status, g.createdBy, tabFavicons.get(g.tabId) ?? ""]),
  });
  if (signature === lastGrantsSignature) return;
  lastGrantsSignature = signature;

  const list = $("grants");
  list.replaceChildren();

  for (const grant of sorted) {
    const isCurrent = grant.tabId === activeTab.tabId;
    const li = h("li", `grant-item${isCurrent ? " is-active-tab" : ""}`);

    const mainBtn = h("button", "grant-main");
    mainBtn.type = "button";
    mainBtn.title = `${grant.title || grant.url}\n${grant.url}`;
    mainBtn.addEventListener("click", () => {
      void focusTab(grant.tabId);
    });

    const iconSlot = h("span", "grant-icon");
    iconSlot.setAttribute("aria-hidden", "true");
    renderTabIcon(iconSlot, tabFavicons.get(grant.tabId));

    const body = h("span", "grant-body");
    const titleRow = h("span", "grant-title-row");
    titleRow.append(h("span", "grant-title", grant.title || t("（无标题）", "(untitled)")));

    if (grant.status === "blocked") {
      titleRow.append(h("span", "tag tag-danger", t("已阻止", "Blocked")));
    } else if (grant.status === "paused") {
      titleRow.append(h("span", "tag tag-warn", t("已暂停", "Paused")));
    } else if (isCurrent) {
      titleRow.append(h("span", "tag tag-active", t("当前", "Current")));
    } else if (grant.createdBy === "agent") {
      titleRow.append(h("span", "tag", t("会话", "Session")));
    }

    const meta = h("span", "grant-meta mono", compactUrl(grant.url));
    body.append(titleRow, meta);
    mainBtn.append(iconSlot, body);

    const stop = h("button", "grant-stop");
    stop.type = "button";
    stop.title = t("停止并释放此页面", "Stop & release this page");
    stop.setAttribute("aria-label", t(`停止并释放 ${grant.title || grant.url}`, `Stop & release ${grant.title || grant.url}`));
    stop.append(createCloseSvg(), h("span", undefined, t("释放", "Release")));
    stop.addEventListener("click", () => void action({ type: "stop-tab", tabId: grant.tabId }));

    li.append(mainBtn, stop);
    list.append(li);
  }
}

function refresh(): void {
  const s = status;
  renderStatusHeader();
  setAlert("error", s.lastError || "");

  if (s.connected) showRepair = false;

  const isOfflinePaired = s.paired && !s.connected;
  show($("offline-section"), isOfflinePaired);
  if (isOfflinePaired) {
    $("offline-title").textContent = s.connecting
      ? t("正在连接 Agent 桌面端…", "Connecting to Agent desktop…")
      : t("已配对，等待 Agent 桌面端", "Paired — waiting for Agent desktop");
    $("offline-desc").textContent = t(
      "请确认桌面端正在运行，且浏览器插件处于启用状态；扩展会自动重连。",
      "Make sure the desktop app is running with the browser plugin enabled. The extension reconnects automatically.",
    );
    const toggleBtn = $("toggle-repair");
    toggleBtn.setAttribute("aria-expanded", String(showRepair));
    $("toggle-repair-label").textContent = showRepair
      ? t("收起重新配对", "Hide re-pair form")
      : t("重新配对或更换地址", "Re-pair or change address");
  }

  const showPairForm = !s.connected && (!s.paired || showRepair);
  show($("pair-section"), showPairForm);
  if (showPairForm) {
    const serverInput = $<HTMLInputElement>("server");
    if (!busy && document.activeElement !== serverInput && s.server) serverInput.value = s.server;
  }

  show($("paired-section"), s.connected);
  show($("footer-bar"), s.paired);

  const shared = s.accessMode === "shared";
  const strictBtn = $<HTMLButtonElement>("mode-strict");
  const sharedBtn = $<HTMLButtonElement>("mode-shared");
  strictBtn.setAttribute("aria-checked", String(!shared));
  sharedBtn.setAttribute("aria-checked", String(shared));
  strictBtn.disabled = !s.connected;
  sharedBtn.disabled = !s.connected;
  $("mode-desc").textContent = shared
    ? t("所有普通网页标签页均可直接供 Agent 使用，无需逐页移交。", "All ordinary http/https tabs are available to Agent without per-tab handoff.")
    : t("仅可使用你手动授权或由 Agent 会话打开的标签页。", "Agent can only access tabs you explicitly hand over or tabs opened by a session.");

  renderCurrentTabCard(shared);
  renderGrantsList();
}

async function focusTab(tabId: number): Promise<void> {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (typeof tab.windowId === "number") {
      await chrome.windows.update(tab.windowId, { focused: true });
    }
    await chrome.tabs.update(tabId, { active: true });
    window.close();
  } catch {
    await reload();
  }
}

async function readBrowserTabs(): Promise<void> {
  try {
    const [allTabs, activeTabs] = await Promise.all([
      chrome.tabs.query({}),
      chrome.tabs.query({ active: true, currentWindow: true }),
    ]);
    const nextFavicons = new Map<number, string>();
    for (const tab of allTabs) {
      if (typeof tab.id === "number" && tab.favIconUrl) {
        const safe = safeFaviconUrl(tab.favIconUrl);
        if (safe) nextFavicons.set(tab.id, safe);
      }
    }
    tabFavicons = nextFavicons;

    const current = activeTabs[0];
    if (current && typeof current.id === "number") {
      const url = current.url ?? "";
      activeTab = {
        tabId: current.id,
        windowId: current.windowId,
        title: current.title ?? "",
        url,
        favIconUrl: safeFaviconUrl(current.favIconUrl),
        grantable: !current.incognito && isHttpUrl(url),
      };
    } else {
      activeTab = { title: "", url: "", grantable: false };
    }
  } catch {
    // Keep last known tab metadata if query transiently fails.
  }
}

async function reload(): Promise<void> {
  await readBrowserTabs();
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
    if (result && result.ok === false) setAlert("action-error", result.error || t("操作失败。", "The action failed."));
    else setAlert("action-error", "");
    await reload();
    return result;
  } catch (error) {
    setAlert("action-error", error instanceof Error ? error.message : String(error));
    return undefined;
  }
}

async function submitPair(): Promise<void> {
  if (busy) return;
  busy = true;
  const btn = $<HTMLButtonElement>("pair");
  btn.disabled = true;
  $("pair-btn-label").textContent = t("配对中…", "Pairing…");
  setAlert("error", "");
  try {
    const result = (await chrome.runtime.sendMessage({
      type: "pair",
      server: $<HTMLInputElement>("server").value,
      code: $<HTMLInputElement>("code").value,
    })) as { ok?: boolean; error?: string };
    if (result && result.ok === false) setAlert("error", result.error || t("配对失败。", "Pairing failed."));
    else $<HTMLInputElement>("code").value = "";
  } finally {
    busy = false;
    btn.disabled = false;
    $("pair-btn-label").textContent = t("配对连接", "Pair with Agent");
    await reload();
  }
}

function setMode(mode: "strict" | "shared"): void {
  if (!status.connected || status.accessMode === mode) return;
  void action({ type: "set-mode", mode });
}

$("pair").addEventListener("click", () => void submitPair());

for (const id of ["code", "server"]) {
  $(id).addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      void submitPair();
    }
  });
}

$("toggle-repair").addEventListener("click", () => {
  showRepair = !showRepair;
  refresh();
  if (showRepair) $<HTMLInputElement>("code").focus();
});

$("mode-strict").addEventListener("click", () => setMode("strict"));
$("mode-shared").addEventListener("click", () => setMode("shared"));
$("mode-group").addEventListener("keydown", (event) => {
  if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
    event.preventDefault();
    const next = status.accessMode === "shared" ? "strict" : "shared";
    setMode(next);
    $(next === "shared" ? "mode-shared" : "mode-strict").focus();
  }
});

$("grant-current").addEventListener("click", () => {
  void (async () => {
    if (typeof activeTab.tabId !== "number") return;
    const result = (await action({ type: "grant", tabId: activeTab.tabId })) as { ok?: boolean } | undefined;
    if (result && result.ok !== false) window.close();
  })();
});

$("stop-all").addEventListener("click", () => void action({ type: "stop-all" }));

$("forget").addEventListener("click", () => {
  if (!forgetArmed) {
    forgetArmed = true;
    const btn = $("forget");
    btn.classList.add("is-confirming");
    btn.textContent = t("确认解除？", "Confirm unpair?");
    if (forgetTimer !== undefined) clearTimeout(forgetTimer);
    forgetTimer = setTimeout(resetForgetConfirm, 3500);
    return;
  }
  resetForgetConfirm();
  void action({ type: "forget" });
});

applyStaticLocale();
void reload();
statusTimer = setInterval(() => void reload(), 700);
window.addEventListener("unload", () => {
  if (statusTimer !== undefined) clearInterval(statusTimer);
  if (forgetTimer !== undefined) clearTimeout(forgetTimer);
});
