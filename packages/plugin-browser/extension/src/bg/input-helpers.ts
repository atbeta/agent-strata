import { isObject, parseElementRef, type WireGrant } from "../../../src/protocol";
import { requireAttached } from "./connection";
import { resolveTargetFrame } from "./frames";
import {
  PROTECTED_METHODS,
  PageError,
  bg,
  cdp,
  evaluate,
  needGrant,
  protectedUrl,
  sleep,
  sleepUnlessAborted,
  t,
  type DialogRecord,
  type TabRuntime,
} from "./state";

const KEY_NAMES: Record<string, { key: string; code: string; vk: number; text?: string }> = {
  Enter: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
  Return: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", vk: 9 },
  Escape: { key: "Escape", code: "Escape", vk: 27 },
  Esc: { key: "Escape", code: "Escape", vk: 27 },
  Backspace: { key: "Backspace", code: "Backspace", vk: 8 },
  Delete: { key: "Delete", code: "Delete", vk: 46 },
  Insert: { key: "Insert", code: "Insert", vk: 45 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
  Home: { key: "Home", code: "Home", vk: 36 },
  End: { key: "End", code: "End", vk: 35 },
  PageUp: { key: "PageUp", code: "PageUp", vk: 33 },
  PageDown: { key: "PageDown", code: "PageDown", vk: 34 },
  Space: { key: " ", code: "Space", vk: 32, text: " " },
};

const MODIFIER_BITS: Record<string, number> = {
  alt: 1,
  option: 1,
  ctrl: 2,
  control: 2,
  meta: 4,
  cmd: 4,
  command: 4,
  shift: 8,
};

const EDITING_COMMANDS = new Set(["selectAll", "copy", "cut", "paste", "undo", "redo"]);

export function parseKeyChord(chord: string): { key: string; code: string; vk: number; text?: string; modifiers: number } {
  const parts = chord.split("+").map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0) throw new PageError("BAD_KEY", t("没有指定按键。", "No key was given."));
  let modifiers = 0;
  for (let i = 0; i < parts.length - 1; i++) {
    const bit = MODIFIER_BITS[parts[i]!.toLowerCase()];
    if (bit === undefined) throw new PageError("BAD_KEY", t(`不认识的修饰键：${parts[i]}`, `Unknown modifier: ${parts[i]}`));
    modifiers |= bit;
  }
  const name = parts[parts.length - 1]!;
  const named = KEY_NAMES[name] ?? KEY_NAMES[name.charAt(0).toUpperCase() + name.slice(1)];
  if (named) {
    let text = named.text;
    if (modifiers & (2 | 4 | 1)) text = undefined;
    return { ...named, ...(text !== undefined ? { text } : {}), modifiers };
  }
  if ([...name].length === 1) {
    const ch = name;
    const upper = ch.toUpperCase();
    const letter = /^[a-z]$/i.test(ch);
    const key = modifiers & 8 && letter ? upper : ch;
    const code = letter ? `Key${upper}` : /^[0-9]$/.test(ch) ? `Digit${ch}` : "";
    const text = modifiers & (2 | 4 | 1) ? undefined : key;
    return { key, code, vk: upper.charCodeAt(0), ...(text !== undefined ? { text } : {}), modifiers };
  }
  throw new PageError("BAD_KEY", t(`不认识的按键：${name}`, `Unknown key: ${name}`));
}

export async function pressKey(tabId: number, chord: string, command?: string): Promise<void> {
  const parsed = parseKeyChord(chord);
  const common = {
    key: parsed.key,
    code: parsed.code,
    windowsVirtualKeyCode: parsed.vk,
    nativeVirtualKeyCode: parsed.vk,
    modifiers: parsed.modifiers,
  };
  if (command !== undefined) {
    if (!EDITING_COMMANDS.has(command)) throw new PageError("BAD_KEY", `Unknown editing command: ${command}`);
    await cdp(tabId, "Input.dispatchKeyEvent", { type: "keyDown", ...common, commands: [command] });
    await cdp(tabId, "Input.dispatchKeyEvent", { type: "keyUp", ...common });
    return;
  }
  const down: Record<string, unknown> = {
    type: parsed.text !== undefined ? "keyDown" : "rawKeyDown",
    ...common,
    ...(parsed.text !== undefined ? { text: parsed.text, unmodifiedText: parsed.text } : {}),
  };
  await cdp(tabId, "Input.dispatchKeyEvent", down);
  await cdp(tabId, "Input.dispatchKeyEvent", { type: "keyUp", ...common });
}

export async function typeText(tabId: number, text: string, delayMs: number, signal: AbortSignal): Promise<number> {
  const chars = Array.from(text);
  for (let i = 0; i < chars.length; i++) {
    if (signal.aborted) throw new PageError("ABORTED", t("输入被中断。", "Typing was interrupted."));
    const ch = chars[i]!;
    if (ch === "\r") {
      if (chars[i + 1] === "\n") continue;
      await pressKey(tabId, "Enter");
    } else if (ch === "\n") {
      await pressKey(tabId, "Enter");
    } else if (ch === "\t") {
      await pressKey(tabId, "Tab");
    } else {
      const cp = ch.codePointAt(0) ?? 0;
      const ascii = cp >= 0x20 && cp <= 0x7e;
      const common: Record<string, unknown> = { key: ch };
      if (ch === " ") common.code = "Space";
      else if (ascii && /^[a-z]$/i.test(ch)) common.code = `Key${ch.toUpperCase()}`;
      else if (ascii && /^[0-9]$/.test(ch)) common.code = `Digit${ch}`;
      else common.code = "";
      if (ascii && (cp === 0x20 || /^[a-z0-9]$/i.test(ch))) {
        const vk = cp === 0x20 ? 32 : ch.toUpperCase().charCodeAt(0);
        common.windowsVirtualKeyCode = vk;
        common.nativeVirtualKeyCode = vk;
      }
      await cdp(tabId, "Input.dispatchKeyEvent", {
        type: "keyDown",
        ...common,
        text: ch,
        unmodifiedText: ch,
      });
      await cdp(tabId, "Input.dispatchKeyEvent", { type: "keyUp", ...common });
    }
    if (delayMs > 0 && i < chars.length - 1) await sleepUnlessAborted(delayMs, signal);
  }
  return chars.length;
}

export function waitForNav(tabId: number, timeoutMs: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const entry = () => finish(true);
    const onAbort = () => finish(false);
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      bg.navWaiters.get(tabId)?.delete(entry);
      signal.removeEventListener("abort", onAbort);
      resolve(ok);
    };
    let set = bg.navWaiters.get(tabId);
    if (!set) {
      set = new Set();
      bg.navWaiters.set(tabId, set);
    }
    set.add(entry);
    timer = setTimeout(() => finish(false), timeoutMs);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export async function waitForTabComplete(tabId: number, timeoutMs: number, signal?: AbortSignal): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (signal?.aborted) return;
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab.status === "complete") return;
    } catch {
      return;
    }
    await sleep(100);
  }
}

export function armDialog(runtime: TabRuntime, raw: unknown): void {
  runtime.lastDialog = undefined;
  runtime.dialogPlan = undefined;
  if (!isObject(raw)) return;
  const action = raw.action === "accept" || raw.action === "dismiss" ? raw.action : undefined;
  if (!action) return;
  const promptText = typeof raw.prompt_text === "string" ? raw.prompt_text : undefined;
  runtime.dialogPlan = { action, ...(promptText !== undefined ? { promptText } : {}) };
}

export function finishDialog(runtime: TabRuntime): { dialog?: DialogRecord } {
  runtime.dialogPlan = undefined;
  const dialog = runtime.lastDialog;
  runtime.lastDialog = undefined;
  if (dialog) runtime.dialog = undefined;
  return dialog ? { dialog } : {};
}

export function mouseModifiers(raw: unknown): number {
  if (!Array.isArray(raw)) return 0;
  let bits = 0;
  for (const item of raw) {
    if (typeof item === "string") bits |= MODIFIER_BITS[item.toLowerCase()] ?? 0;
  }
  return bits;
}

export function batchFieldCost(field: Record<string, unknown>): number {
  if (field.kind === "keys") {
    const delay = typeof field.delay_ms === "number" ? field.delay_ms : 0;
    return Array.from(typeof field.text === "string" ? field.text : "").length * Math.min(500, Math.max(0, delay));
  }
  if (field.kind === "paste") return typeof field.wait_ms === "number" ? Math.min(5000, Math.max(0, field.wait_ms)) : 1500;
  return 0;
}

export async function enforceProtectedAction(
  tabId: number,
  grant: WireGrant,
  method: string,
  params: Record<string, unknown>,
): Promise<void> {
  const requiredByMethod = method === "page.paste_secret";
  if (!requiredByMethod && !PROTECTED_METHODS.has(method)) return;
  let framed = false;
  let frameProtected = false;
  const frameSpec = typeof params.frame === "string" ? params.frame : parseElementRef(params.ref)?.frameAlias;
  if (frameSpec) {
    framed = true;
    const runtime = await requireAttached(tabId);
    const { frame } = await resolveTargetFrame(tabId, runtime, frameSpec, params.ref);
    frameProtected = protectedUrl(frame.url);
  }
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  const topProtected = protectedUrl(tab?.url) || protectedUrl(grant.url);
  const required = requiredByMethod || topProtected || frameProtected || (framed && bg.protectedOrigins.size > 0);
  if (!required) return;
  const token = typeof params.approval === "string" ? params.approval : "";
  const tool = typeof params.approvalTool === "string" ? params.approvalTool : "";
  const approval = bg.protectedApprovals.get(token);
  if (!approval || approval.expiresAt < Date.now() || approval.tabId !== tabId || approval.tool !== tool) {
    throw new PageError("PROTECTED_CONFIRM", "This page or clipboard action needs fresh reader approval through Strata.");
  }
  bg.protectedApprovals.delete(token);
}

export async function pageDoctor(tabId: number): Promise<Record<string, unknown>> {
  needGrant(tabId, true, true);
  const runtime = bg.runtimes.get(tabId);
  if (!runtime?.attached) return { attached: false };
  return {
    attached: true,
    ...(runtime.lastDocument ? { lastDocument: runtime.lastDocument } : {}),
    failedRequests: runtime.networkEntries
      .filter((entry) => entry.failed !== undefined || (entry.status ?? 0) >= 400)
      .slice(-5)
      .map((entry) => ({
        seq: entry.seq,
        method: entry.method,
        url: entry.url,
        ...(entry.frame ? { frame: entry.frame } : {}),
        ...(entry.status !== undefined ? { status: entry.status } : {}),
        ...(entry.failed !== undefined ? { failed: entry.failed } : {}),
      })),
    consoleErrors: runtime.consoleEntries
      .filter((entry) => ["error", "assert"].includes(entry.level.toLowerCase()))
      .slice(-5)
      .map((entry) => ({ seq: entry.seq, text: entry.text.slice(0, 500), ...(entry.frame ? { frame: entry.frame } : {}) })),
    pendingRequests: runtime.networkEntries.filter((entry) => entry.status === undefined && entry.failed === undefined).length,
    routeCount: runtime.routes.length,
    navEpoch: runtime.navEpoch,
    emulated:
      runtime.emulated !== undefined ||
      runtime.mediaEmulation !== undefined ||
      runtime.networkEmulation !== undefined ||
      runtime.cpuRate !== undefined,
    tracing: runtime.tracing !== undefined,
  };
}

export async function showHandoffBanner(tabId: number, reason: string): Promise<boolean> {
  const title = t("已交还人工控制", "Control handed back to you");
  const hint = t("完成后可通过 Agent Handoff 扩展重新授权此页。", "When finished, use the Agent Handoff extension to grant this page again.");
  const dismiss = t("关闭提示", "Dismiss notice");
  const result = await evaluate(
    tabId,
    `(() => {
      const reason = ${JSON.stringify(reason)};
      document.getElementById("agent-handoff-notice")?.remove();
      const host = document.createElement("div");
      host.id = "agent-handoff-notice";
      host.style.cssText = "position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:2147483647;max-width:min(680px,calc(100vw - 32px));font-family:system-ui,sans-serif";
      const root = host.attachShadow({ mode: "closed" });
      const box = document.createElement("div");
      box.style.cssText = "display:flex;align-items:flex-start;gap:12px;padding:14px 16px;border:1px solid #d69e2e;border-radius:12px;background:#fffbeb;color:#451a03;box-shadow:0 8px 30px #0003;font-size:14px;line-height:1.45";
      const copy = document.createElement("div");
      const heading = document.createElement("strong");
      heading.textContent = ${JSON.stringify(title)};
      heading.style.display = "block";
      const detail = document.createElement("div");
      detail.textContent = reason;
      detail.style.marginTop = "4px";
      const hint = document.createElement("div");
      hint.textContent = ${JSON.stringify(hint)};
      hint.style.cssText = "margin-top:4px;opacity:.8;font-size:12px";
      copy.append(heading, detail, hint);
      const close = document.createElement("button");
      close.type = "button";
      close.textContent = "×";
      close.setAttribute("aria-label", ${JSON.stringify(dismiss)});
      close.style.cssText = "border:0;background:transparent;color:inherit;font-size:22px;cursor:pointer;padding:0 2px;line-height:1";
      close.addEventListener("click", () => host.remove());
      box.append(copy, close);
      root.append(box);
      (document.documentElement || document.body).append(host);
      return host.isConnected;
    })()`,
  );
  return result === true;
}
