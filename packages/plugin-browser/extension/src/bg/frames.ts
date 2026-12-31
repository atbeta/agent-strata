import { isHttpUrl, isObject, originOf, parseElementRef } from "../../../src/protocol";
import type { CleanHtml } from "../clean-html";
import { readTextExpression, type Target } from "../page-scripts";
import { aliasForFrameId, removeChildSession } from "./debugger-events";
import {
  PageError,
  cdp,
  checkRefDoc,
  chromeError,
  evaluate,
  sleep,
  type Found,
  type PreAttachNetworkEntry,
  type ResolvedFrame,
  type TabRuntime,
} from "./state";

const MIME_BY_EXT: Record<string, string> = {
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".md": "text/markdown",
  ".html": "text/html",
  ".htm": "text/html",
  ".css": "text/css",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".ts": "text/typescript",
  ".json": "application/json",
  ".xml": "application/xml",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tar": "application/x-tar",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

export function matchesAccept(filePath: string, acceptRaw: string): boolean {
  const tokens = acceptRaw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (tokens.length === 0) return true;
  const base = filePath.split(/[/\\]/).pop()?.toLowerCase() ?? "";
  const dot = base.lastIndexOf(".");
  const ext = dot >= 0 ? base.slice(dot) : "";
  const mime = ext ? MIME_BY_EXT[ext] : undefined;
  for (const token of tokens) {
    if (token === "*" || token === "*/*") return true;
    if (token.startsWith(".")) {
      if (ext === token) return true;
    } else if (token.endsWith("/*")) {
      const prefix = token.slice(0, -1);
      if (mime && mime.startsWith(prefix)) return true;
    } else if (mime && mime === token) {
      return true;
    }
  }
  if (!mime && tokens.every((t) => !t.startsWith("."))) return true;
  return false;
}

export async function applyFileInput(
  tabId: number,
  frame: ResolvedFrame,
  objectId: string,
  files: string[],
): Promise<Array<{ name?: string; size?: number; type?: string }>> {
  if (files.length === 0) {
    await cdp(
      tabId,
      "Runtime.callFunctionOn",
      {
        objectId,
        returnByValue: true,
        functionDeclaration: `function() {
          this.value = "";
          if (this.files && this.files.length > 0 && typeof DataTransfer !== "undefined") {
            try { this.files = new DataTransfer().files; } catch (e) { /* readonly FileList fallback */ }
          }
          this.dispatchEvent(new Event("input", { bubbles: true }));
          this.dispatchEvent(new Event("change", { bubbles: true }));
        }`,
      },
      frame.sessionId,
    );
  } else {
    await cdp(tabId, "DOM.setFileInputFiles", { objectId, files }, frame.sessionId);
  }
  const readBack = await cdp(
    tabId,
    "Runtime.callFunctionOn",
    {
      objectId,
      returnByValue: true,
      functionDeclaration: `function() {
        const list = this.files ? Array.from(this.files) : [];
        return list.map((f) => ({ name: f.name, size: f.size, type: f.type }));
      }`,
    },
    frame.sessionId,
  );
  const attached =
    isObject(readBack.result) && Array.isArray(readBack.result.value)
      ? (readBack.result.value as Array<{ name?: string; size?: number; type?: string }>)
      : [];
  if (files.length === 0 && attached.length > 0) {
    throw new PageError("CLEAR_FAILED", "Chrome did not clear the file input; files are still attached");
  }
  if (files.length > 0 && attached.length === 0) {
    throw new PageError("UPLOAD_FAILED", "Chrome did not attach the file(s); check file permissions and path");
  }
  return attached;
}

export async function listFrames(tabId: number, runtime: TabRuntime): Promise<ResolvedFrame[]> {
  interface RawFrame {
    frameId: string;
    parentFrameId?: string;
    url: string;
    name: string;
    sessionId?: string;
    isSessionRoot: boolean;
  }
  const byId = new Map<string, RawFrame>();
  const order: string[] = [];

  const recordTree = (node: unknown, sessionId: string | undefined, isRoot: boolean, fallbackParentId?: string) => {
    if (!isObject(node) || !isObject(node.frame)) return;
    const f = node.frame;
    const frameId = typeof f.id === "string" ? f.id : "";
    if (!frameId) return;
    const parentFrameId = typeof f.parentId === "string" && f.parentId ? f.parentId : fallbackParentId;
    const url = typeof f.url === "string" ? f.url : "";
    const name = typeof f.name === "string" ? f.name : "";
    const existing = byId.get(frameId);
    if (!existing) {
      order.push(frameId);
      byId.set(frameId, { frameId, parentFrameId, url, name, sessionId, isSessionRoot: isRoot });
    } else {
      if (sessionId !== undefined) {
        existing.sessionId = sessionId;
        existing.isSessionRoot = isRoot;
      }
      if (!existing.parentFrameId && parentFrameId) existing.parentFrameId = parentFrameId;
      if (url) existing.url = url;
      if (name) existing.name = name;
    }
    if (Array.isArray(node.childFrames)) {
      for (const child of node.childFrames) {
        recordTree(child, sessionId, false, frameId);
      }
    }
  };

  const topTree = await cdp(tabId, "Page.getFrameTree").catch(() => ({}) as Record<string, unknown>);
  if (isObject(topTree.frameTree)) {
    recordTree(topTree.frameTree, undefined, true);
  }
  const pendingAttaches = [...runtime.childSessions.values()]
    .map((info) => info.attaching)
    .filter((p): p is Promise<void> => p !== undefined);
  if (pendingAttaches.length > 0) {
    await Promise.race([Promise.allSettled(pendingAttaches), sleep(500)]);
  }
  const deadSessions: string[] = [];
  for (const [sid, info] of [...runtime.childSessions.entries()]) {
    const childTree = await cdp(tabId, "Page.getFrameTree", {}, sid).catch(() => undefined);
    if (childTree && isObject(childTree.frameTree)) {
      recordTree(childTree.frameTree, sid, true);
    } else if (info.ready) {
      deadSessions.push(sid);
    }
  }
  for (const sid of deadSessions) removeChildSession(runtime, sid);

  if (order.length === 0) {
    const fallbackId = runtime.mainFrameId ?? "main";
    return [
      {
        alias: "f0",
        frameId: fallbackId,
        url: "",
        name: "",
        crossOrigin: false,
        sessionId: undefined,
        isSessionRoot: true,
      },
    ];
  }

  const mainId = order.find((id) => !byId.get(id)?.parentFrameId && byId.get(id)?.sessionId === undefined) ?? order[0]!;
  runtime.mainFrameId = mainId;
  const mainOrigin = originOf(byId.get(mainId)?.url ?? "");

  const reachable = new Set<string>([mainId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const id of order) {
      if (reachable.has(id)) continue;
      const parentId = byId.get(id)?.parentFrameId;
      if (parentId && reachable.has(parentId)) {
        reachable.add(id);
        grew = true;
      }
    }
  }
  const liveSessions = new Set<string>();
  for (const id of reachable) {
    const sid = byId.get(id)?.sessionId;
    if (sid) liveSessions.add(sid);
  }
  for (const [sid, info] of [...runtime.childSessions.entries()]) {
    if (!liveSessions.has(sid) && info.ready) removeChildSession(runtime, sid);
  }

  const aliasOf = (frameId: string): string => aliasForFrameId(runtime, frameId);
  const orderedIds = [mainId, ...order.filter((id) => id !== mainId && reachable.has(id))];
  return orderedIds.map((id) => {
    const raw = byId.get(id)!;
    const alias = aliasOf(id);
    const parentAlias = raw.parentFrameId ? aliasOf(raw.parentFrameId) : undefined;
    const fOrigin = originOf(raw.url);
    const crossOrigin =
      id !== mainId &&
      (raw.sessionId !== undefined || (fOrigin !== undefined && mainOrigin !== undefined && fOrigin !== mainOrigin));
    return {
      alias,
      frameId: raw.frameId,
      ...(raw.parentFrameId ? { parentFrameId: raw.parentFrameId } : {}),
      ...(parentAlias ? { parentAlias } : {}),
      url: raw.url,
      name: raw.name,
      crossOrigin,
      sessionId: raw.sessionId,
      isSessionRoot: raw.isSessionRoot,
    };
  });
}

export async function resolveTargetFrame(
  tabId: number,
  runtime: TabRuntime,
  frameParam: unknown,
  refParam?: unknown,
): Promise<{ frame: ResolvedFrame; all: ResolvedFrame[] }> {
  const all = await listFrames(tabId, runtime);
  const refParsed = typeof refParam === "string" ? parseElementRef(refParam) : undefined;
  const specRaw = typeof frameParam === "string" && frameParam.trim() ? frameParam.trim() : undefined;

  const findBySpec = (spec: string): ResolvedFrame => {
    const lower = spec.toLowerCase();
    const byAlias = all.find((f) => f.alias.toLowerCase() === lower);
    if (byAlias) return byAlias;
    const byId = all.find((f) => f.frameId === spec);
    if (byId) return byId;
    const byName = all.filter((f) => f.name && f.name === spec);
    if (byName.length === 1) return byName[0]!;
    const byUrl = all.filter((f) => f.url.toLowerCase().includes(lower));
    if (byUrl.length === 1) return byUrl[0]!;
    if (byUrl.length > 1) {
      const choices = byUrl.map((f) => `${f.alias} (${f.url})`).join(", ");
      throw new PageError("AMBIGUOUS_FRAME", `frame "${spec}" matches multiple frames: ${choices}. Pass an exact alias from browser_list_frames.`);
    }
    throw new PageError("NO_SUCH_FRAME", `no frame matches "${spec}". Call browser_list_frames to list available frames.`);
  };

  if (specRaw && refParsed?.frameAlias) {
    const explicit = findBySpec(specRaw);
    const fromRef = findBySpec(refParsed.frameAlias);
    if (explicit.frameId !== fromRef.frameId) {
      throw new PageError(
        "BAD_FRAME",
        `frame "${specRaw}" (${explicit.alias}) conflicts with ref ${refParsed.ref} (belongs to ${fromRef.alias}).`,
      );
    }
    return { frame: explicit, all };
  }
  if (specRaw) return { frame: findBySpec(specRaw), all };
  if (refParsed?.frameAlias) return { frame: findBySpec(refParsed.frameAlias), all };
  return { frame: all[0]!, all };
}

export async function resolveContextId(
  tabId: number,
  runtime: TabRuntime,
  frame: ResolvedFrame,
): Promise<number | undefined> {
  if (frame.isSessionRoot) return undefined;
  const key = `${frame.sessionId ?? ""}:${frame.frameId}`;
  const existing = runtime.defaultContexts.get(key);
  if (existing !== undefined) return existing;
  for (let i = 0; i < 6; i++) {
    await sleep(25);
    const hit = runtime.defaultContexts.get(key);
    if (hit !== undefined) return hit;
  }
  await cdp(tabId, "Runtime.disable", {}, frame.sessionId).catch(() => {});
  await cdp(tabId, "Runtime.enable", {}, frame.sessionId).catch(() => {});
  for (let i = 0; i < 10; i++) {
    await sleep(25);
    const hit = runtime.defaultContexts.get(key);
    if (hit !== undefined) return hit;
  }
  throw new PageError(
    "FRAME_CONTEXT_MISSING",
    `could not find execution context for frame ${frame.alias} (${frame.url || frame.frameId})`,
  );
}

export async function evaluateInFrame(
  tabId: number,
  runtime: TabRuntime,
  frame: ResolvedFrame,
  expression: string,
): Promise<unknown> {
  const contextId = await resolveContextId(tabId, runtime, frame);
  return evaluate(tabId, expression, frame.sessionId, contextId);
}

let offscreenQueue: Promise<unknown> = Promise.resolve();

export function cleanForPaste(html: string, baseUrl: string): Promise<CleanHtml> {
  const run = async (): Promise<CleanHtml> => {
    await chrome.offscreen
      .createDocument({
        url: "offscreen.html",
        reasons: ["DOM_PARSER" as chrome.offscreen.Reason],
        justification: "Remove scripts and unsafe links from HTML before it is pasted into an editor.",
      })
      .catch((error) => {
        if (!/single offscreen/i.test(chromeError(error))) throw error;
      });
    try {
      const reply: unknown = await chrome.runtime.sendMessage({ type: "clean-html", html, baseUrl });
      if (!isObject(reply) || reply.ok !== true || typeof reply.safe !== "string" || typeof reply.plain !== "string") {
        throw new PageError("BAD_HTML", isObject(reply) && typeof reply.error === "string" ? reply.error : "the HTML could not be cleaned");
      }
      return { safe: reply.safe, plain: reply.plain };
    } finally {
      await chrome.offscreen.closeDocument().catch(() => {});
    }
  };
  const next = offscreenQueue.then(run);
  offscreenQueue = next.catch(() => {});
  return next;
}

export function readClipboardSecret(): Promise<string> {
  const run = async (): Promise<string> => {
    const helper = await chrome.windows.create({
      url: chrome.runtime.getURL("offscreen.html"),
      type: "popup",
      focused: true,
      width: 240,
      height: 120,
    });
    if (!helper || typeof helper.id !== "number") throw new PageError("CLIPBOARD_READ", "Chrome could not open the focused clipboard helper window.");
    try {
      let reply: unknown;
      for (let attempt = 0; attempt < 30; attempt++) {
        reply = await chrome.runtime.sendMessage({ type: "read-clipboard" }).catch(() => undefined);
        if (isObject(reply) && reply.ok === true) break;
        if (isObject(reply) && typeof reply.error === "string" && !/not focused/i.test(reply.error)) break;
        await sleep(50);
      }
      if (!isObject(reply) || reply.ok !== true || typeof reply.text !== "string") {
        const reason = isObject(reply) && typeof reply.error === "string" ? `: ${reply.error.slice(0, 300)}` : "";
        throw new PageError("CLIPBOARD_READ", `Chrome did not allow clipboard reading; check the extension permission and try again after approval${reason}`);
      }
      if (!reply.text) throw new PageError("CLIPBOARD_EMPTY", "The clipboard contains no text to paste.");
      if (reply.text.length > 100_000) throw new PageError("CLIPBOARD_TOO_LARGE", "Clipboard text is limited to 100000 characters.");
      return reply.text;
    } finally {
      if (typeof helper.id === "number") await chrome.windows.remove(helper.id).catch(() => {});
    }
  };
  const next = offscreenQueue.then(run);
  offscreenQueue = next.catch(() => {});
  return next;
}

export async function frameViewportRect(
  tabId: number,
  _runtime: TabRuntime,
  frame: ResolvedFrame,
  all: ResolvedFrame[],
  scrollOwner = true,
): Promise<{ x: number; y: number; w: number; h: number }> {
  if (frame.alias === "f0") {
    const size = (await evaluate(tabId, "({ w: innerWidth, h: innerHeight })")) as { w?: number; h?: number } | undefined;
    return { x: 0, y: 0, w: size?.w ?? 800, h: size?.h ?? 600 };
  }
  const byId = new Map(all.map((f) => [f.frameId, f] as const));
  const chain: ResolvedFrame[] = [];
  let cursor: ResolvedFrame | undefined = frame;
  while (cursor && cursor.alias !== "f0") {
    chain.unshift(cursor);
    cursor = cursor.parentFrameId ? byId.get(cursor.parentFrameId) : undefined;
  }
  let x = 0;
  let y = 0;
  let w = 0;
  let h = 0;
  for (const child of chain) {
    const parent = child.parentFrameId ? byId.get(child.parentFrameId) : all[0];
    if (!parent) break;
    const owner = await cdp(tabId, "DOM.getFrameOwner", { frameId: child.frameId }, parent.sessionId);
    const backendNodeId = typeof owner.backendNodeId === "number" ? owner.backendNodeId : undefined;
    if (backendNodeId === undefined) {
      throw new PageError("FRAME_OFFSET_FAILED", `could not locate iframe element for ${child.alias}`);
    }
    const resolved = await cdp(tabId, "DOM.resolveNode", { backendNodeId }, parent.sessionId);
    const objectId = isObject(resolved.object) && typeof resolved.object.objectId === "string"
      ? resolved.object.objectId
      : undefined;
    if (!objectId) {
      throw new PageError("FRAME_OFFSET_FAILED", `could not resolve iframe node for ${child.alias}`);
    }
    try {
      const fn = scrollOwner
        ? `function() {
            const r0 = this.getBoundingClientRect();
            if (r0.bottom <= 0 || r0.top >= innerHeight || r0.right <= 0 || r0.left >= innerWidth) {
              this.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
            }
            const r = this.getBoundingClientRect();
            const s = getComputedStyle(this);
            const bl = parseFloat(s.borderLeftWidth) || 0;
            const br = parseFloat(s.borderRightWidth) || 0;
            const bt = parseFloat(s.borderTopWidth) || 0;
            const bb = parseFloat(s.borderBottomWidth) || 0;
            const pl = parseFloat(s.paddingLeft) || 0;
            const pr = parseFloat(s.paddingRight) || 0;
            const pt = parseFloat(s.paddingTop) || 0;
            const pb = parseFloat(s.paddingBottom) || 0;
            return { x: r.left + bl + pl, y: r.top + bt + pt, w: Math.max(0, r.width - bl - br - pl - pr), h: Math.max(0, r.height - bt - bb - pt - pb) };
          }`
        : `function() {
            const r = this.getBoundingClientRect();
            const s = getComputedStyle(this);
            const bl = parseFloat(s.borderLeftWidth) || 0;
            const br = parseFloat(s.borderRightWidth) || 0;
            const bt = parseFloat(s.borderTopWidth) || 0;
            const bb = parseFloat(s.borderBottomWidth) || 0;
            const pl = parseFloat(s.paddingLeft) || 0;
            const pr = parseFloat(s.paddingRight) || 0;
            const pt = parseFloat(s.paddingTop) || 0;
            const pb = parseFloat(s.paddingBottom) || 0;
            return { x: r.left + bl + pl, y: r.top + bt + pt, w: Math.max(0, r.width - bl - br - pl - pr), h: Math.max(0, r.height - bt - bb - pt - pb) };
          }`;
      const call = await cdp(
        tabId,
        "Runtime.callFunctionOn",
        { objectId, functionDeclaration: fn, returnByValue: true },
        parent.sessionId,
      );
      const val = isObject(call.result) && isObject(call.result.value) ? call.result.value : undefined;
      if (!val || typeof val.x !== "number" || typeof val.y !== "number") {
        throw new PageError("FRAME_OFFSET_FAILED", `could not measure iframe bounds for ${child.alias}`);
      }
      x += val.x;
      y += val.y;
      w = typeof val.w === "number" ? val.w : w;
      h = typeof val.h === "number" ? val.h : h;
    } finally {
      await cdp(tabId, "Runtime.releaseObject", { objectId }, parent.sessionId).catch(() => {});
    }
  }
  return { x, y, w, h };
}

export async function readTabThrottleState(tabId: number): Promise<{ visibilityState: string; active: boolean; throttled: boolean }> {
  const [vis, tab] = await Promise.all([
    evaluate(tabId, "document.visibilityState").catch(() => "visible"),
    chrome.tabs.get(tabId).catch(() => undefined),
  ]);
  const visibilityState = typeof vis === "string" ? vis : "visible";
  const active = tab ? tab.active === true : true;
  return { visibilityState, active, throttled: !active || visibilityState !== "visible" };
}

export function targetFrom(params: Record<string, unknown>, required: boolean, allowText = false): Target | undefined {
  if (typeof params.ref === "string") {
    const parsed = parseElementRef(params.ref);
    if (!parsed) throw new PageError("BAD_REF", "ref must look like e3 or f2:e12");
    return { ref: parsed.ref };
  }
  if (typeof params.selector === "string" && params.selector.trim()) return { selector: params.selector };
  if (allowText && typeof params.text === "string" && params.text.trim()) {
    return { text: params.text.trim(), ...(params.exact === true ? { exact: true } : {}) };
  }
  if (required) {
    throw new PageError(
      "BAD_REQUEST",
      allowText
        ? "give ref (from browser_snapshot_page), selector, or visible text"
        : "give ref (from browser_snapshot_page) or selector",
    );
  }
  return undefined;
}

export async function buildAccessibilityTree(tabId: number, frame: ResolvedFrame): Promise<string | undefined> {
  try {
    const res = await cdp(
      tabId,
      "Accessibility.getFullAXTree",
      { depth: 6, ...(frame.isSessionRoot ? {} : { frameId: frame.frameId }) },
      frame.sessionId,
    );
    const nodes = Array.isArray(res.nodes) ? res.nodes.filter(isObject) : [];
    if (nodes.length === 0) return undefined;
    const byId = new Map<string, Record<string, unknown>>();
    for (const node of nodes) {
      if (typeof node.nodeId === "string") byId.set(node.nodeId, node);
    }
    const lines: string[] = [];
    let chars = 0;
    const MAX_CHARS = 12_000;
    const walk = (id: string, depth: number) => {
      if (chars >= MAX_CHARS) return;
      const node = byId.get(id);
      if (!node) return;
      const ignored = node.ignored === true;
      const roleObj = isObject(node.role) ? node.role : {};
      const nameObj = isObject(node.name) ? node.name : {};
      const role = typeof roleObj.value === "string" ? roleObj.value : "";
      const name = typeof nameObj.value === "string" ? nameObj.value.replace(/\s+/g, " ").trim().slice(0, 160) : "";
      const skip = ignored || role === "none" || role === "generic" || role === "InlineTextBox";
      if (!skip && (role || name)) {
        const indent = "  ".repeat(Math.min(depth, 8));
        const line = name ? `${indent}${role}: ${JSON.stringify(name)}` : `${indent}${role}`;
        if (chars + line.length + 1 <= MAX_CHARS) {
          lines.push(line);
          chars += line.length + 1;
        } else {
          chars = MAX_CHARS;
          return;
        }
      }
      const kids = Array.isArray(node.childIds) ? node.childIds : [];
      for (const kid of kids) {
        if (typeof kid === "string") walk(kid, skip ? depth : depth + 1);
        if (chars >= MAX_CHARS) return;
      }
    };
    const rootId = typeof nodes[0]?.nodeId === "string" ? nodes[0].nodeId : undefined;
    if (rootId) walk(rootId, 0);
    if (chars >= MAX_CHARS) lines.push("… (truncated)");
    return lines.length > 0 ? lines.join("\n") : undefined;
  } catch {
    return undefined;
  }
}

export function waitBudget(params: Record<string, unknown>): number {
  return Math.min(30_000, Math.max(0, typeof params.timeout_ms === "number" ? Math.floor(params.timeout_ms) : 5000));
}

export async function untilReady(
  tabId: number,
  runtime: TabRuntime,
  frame: ResolvedFrame,
  target: Target,
  expression: () => string,
  budget: number,
  signal: AbortSignal,
  settle?: (found: Found) => Promise<boolean>,
): Promise<Found> {
  if ("ref" in target && !runtime.refDocs.has(frame.frameId)) {
    throw new PageError("STALE_REF", "Take a fresh browser_snapshot_page before using an element ref.");
  }
  const deadline = Date.now() + budget;
  for (;;) {
    if (signal.aborted) throw new PageError("ABORTED", "the action was interrupted");
    const found = (await evaluateInFrame(tabId, runtime, frame, expression()).catch((error) => {
      if (error instanceof PageError && error.code === "PAGE_ERROR") return { ok: false, why: error.message, retry: true };
      throw error;
    })) as Found | undefined;
    if (isObject(found) && found.ok === true) {
      if ("ref" in target) checkRefDoc(runtime, frame.frameId, found.doc);
      if (!settle || (await settle(found))) return found;
    } else {
      const why = isObject(found) && typeof found.why === "string" ? found.why : "the element is not ready";
      const retry = isObject(found) && found.retry === true;
      if (!retry || Date.now() >= deadline) {
        const stale = why.includes("snapshot");
        const hint = "ref" in target ? " Take a fresh browser_snapshot_page." : "";
        const waited = retry && budget > 0 ? ` (waited ${Math.round(budget / 100) / 10} s)` : "";
        throw new PageError(stale ? "STALE_REF" : retry ? "NOT_READY" : "BAD_TARGET", `${why}${waited}.${hint}`);
      }
    }
    if (Date.now() >= deadline) throw new PageError("NOT_READY", "the element did not settle in time");
    await sleep(100);
  }
}

export async function readPreAttachTiming(
  tabId: number,
  failedOnly: boolean,
  limit: number,
): Promise<PreAttachNetworkEntry[]> {
  try {
    const raw = await evaluate(
      tabId,
      `(() => {
        const out = [];
        const add = (entry, fallbackType) => {
          const url = typeof entry.name === "string" ? entry.name : "";
          if (!/^https?:\\/\\//i.test(url)) return;
          const status = typeof entry.responseStatus === "number" && entry.responseStatus > 0 ? entry.responseStatus : undefined;
          const durationMs = typeof entry.duration === "number" && Number.isFinite(entry.duration) ? Math.round(entry.duration) : undefined;
          const transferSize = typeof entry.transferSize === "number" && entry.transferSize > 0 ? entry.transferSize : undefined;
          const type = (typeof entry.initiatorType === "string" && entry.initiatorType) || fallbackType;
          out.push({ url, type, status, durationMs, transferSize });
        };
        for (const e of performance.getEntriesByType("navigation")) add(e, "document");
        for (const e of performance.getEntriesByType("resource")) add(e, "other");
        return out;
      })()`,
    );
    if (!Array.isArray(raw)) return [];
    const entries: PreAttachNetworkEntry[] = [];
    for (const item of raw) {
      if (!isObject(item) || typeof item.url !== "string" || !isHttpUrl(item.url)) continue;
      const status = typeof item.status === "number" ? item.status : undefined;
      if (failedOnly && (status === undefined || status < 400)) continue;
      entries.push({
        url: item.url,
        type: typeof item.type === "string" ? item.type : "other",
        ...(status !== undefined ? { status } : {}),
        ...(typeof item.durationMs === "number" ? { durationMs: item.durationMs } : {}),
        ...(typeof item.transferSize === "number" ? { transferSize: item.transferSize } : {}),
      });
    }
    return entries.slice(-limit);
  } catch {
    return [];
  }
}

export function focusFreeProbe(target: Target): string {
  return readTextExpression(target, "text", 0, 100);
}
