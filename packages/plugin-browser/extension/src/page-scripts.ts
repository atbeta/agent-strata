// The expressions the extension evaluates in a page through the debugger.
//
// They are plain source strings because Runtime.evaluate takes an expression.
// Keeping them in one module lets tests check the quoting without a browser
// and keeps the selector list in one place.
//
// A ref is a `data-strata-ref` attribute assigned by a snapshot. Refs are
// bound to the document: every snapshot stamps the window with a random doc
// id, and an action refuses a ref from another document.

import { SHADOW_DOM_SOURCE } from "./shadow-dom";

const SELECTOR = [
  "a[href]",
  "button",
  "input",
  "select",
  "textarea",
  "summary",
  "[contenteditable=''],[contenteditable='true']",
  "[role]",
  "[onclick]",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

/**
 * Assign refs and return the interactive elements of the target document or
 * one root container (CSS selector or a ref from the previous snapshot).
 * `offset` skips matching controls so long lists can be paged with maxElements.
 */
export function snapshotExpression(
  maxElements: number,
  locators = false,
  refPrefix = "",
  detail: "interactive" | "with-text" | "tree" = "interactive",
  root: { ref?: string; selector?: string } = {},
  offset = 0,
  filter: string[] = [],
): string {
  const filterTerms = filter.map((term) => term.trim().toLowerCase()).filter(Boolean);
  return `(() => {${SHADOW_DOM_SOURCE}
  const REF = "data-strata-ref";
  const PREFIX = ${JSON.stringify(refPrefix)};
  const DETAIL = ${JSON.stringify(detail)};
  const SELECTOR = ${JSON.stringify(SELECTOR)};
  const MAX = ${JSON.stringify(maxElements)};
  const LOCATORS = ${JSON.stringify(locators)};
  const ROOT_REF = ${JSON.stringify(root.ref ?? "")};
  const ROOT_SELECTOR = ${JSON.stringify(root.selector ?? "")};
  const OFFSET = ${JSON.stringify(Math.max(0, Math.floor(offset)))};
  const FILTER = ${JSON.stringify(filterTerms)};
  const doc = (window.__strataDocId ||= (globalThis.crypto && crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random()));
  let rootEl = null;
  if (ROOT_REF) {
    rootEl = matchAll('[data-strata-ref="' + ROOT_REF + '"]')[0] || null;
    if (!rootEl) return { rootError: "root ref " + ROOT_REF + " is not on the page; take a fresh snapshot or pass a CSS selector" };
  } else if (ROOT_SELECTOR) {
    let foundRoots;
    try { foundRoots = matchAll(ROOT_SELECTOR); } catch (error) {
      return { rootError: "invalid root selector: " + (error && error.message ? error.message : String(error)) };
    }
    if (foundRoots.length === 0) return { rootError: "root selector " + JSON.stringify(ROOT_SELECTOR) + " matches no elements" };
    if (foundRoots.length > 1) return { rootError: "root selector " + JSON.stringify(ROOT_SELECTOR) + " matches " + foundRoots.length + " elements; make it unique" };
    rootEl = foundRoots[0];
  }
  for (const tree of noShadow ? [document] : [document, ...openRoots(document)]) {
    tree.querySelectorAll("[" + REF + "]").forEach((el) => el.removeAttribute(REF));
  }
  const TAG_ROLE = { a: "link", button: "button", select: "combobox", textarea: "textbox", summary: "button" };
  const INPUT_ROLE = { button: "button", checkbox: "checkbox", radio: "radio", range: "slider", submit: "button", reset: "button", search: "searchbox", file: "file" };
  const roleOf = (el) => {
    const role = el.getAttribute("role");
    if (role) return role;
    const tag = el.tagName.toLowerCase();
    if (tag === "input") {
      const type = (el.getAttribute("type") || "text").toLowerCase();
      return INPUT_ROLE[type] || "textbox";
    }
    return TAG_ROLE[tag] || "generic";
  };
  // [name, where it came from]: the source decides which locator fits.
  const named = (el) => {
    const direct = el.getAttribute("aria-label");
    if (direct && direct.trim()) return [direct.trim().slice(0, 240), "aria"];
    const by = el.getAttribute("aria-labelledby");
    if (by) {
      const text = by.split(/\\s+/)
        .map((id) => { const node = el.getRootNode().getElementById(id); return node && node.textContent ? node.textContent.trim() : ""; })
        .filter(Boolean).join(" ");
      if (text) return [text.slice(0, 240), "aria"];
    }
    const labels = el.labels ? Array.from(el.labels).map((l) => (l.innerText || "").trim()).filter(Boolean) : [];
    if (labels.length > 0) return [labels.join(" ").replace(/\\s+/g, " ").slice(0, 240), "label"];
    const tag = el.tagName.toLowerCase();
    const type = tag === "input" ? (el.getAttribute("type") || "text").toLowerCase() : "";
    const own = tag === "input" || tag === "select" || tag === "textarea" ? "" : textOf(el).trim();
    if (own) return [own.replace(/\\s+/g, " ").slice(0, 240), "text"];
    // A password field's value is never a name, and an ordinary input's
    // prefilled value is page data — use only the author-provided labels.
    if (tag === "input" && (type === "submit" || type === "button" || type === "reset")) {
      const value = el.getAttribute("value");
      if (value && value.trim()) return [value.trim().slice(0, 240), "text"];
    }
    for (const attr of ["placeholder", "title", "alt", "name"]) {
      const v = el.getAttribute(attr);
      if (v && v.trim()) return [v.trim().slice(0, 240), attr];
    }
    return ["", ""];
  };
  const matchesFilter = (el) => {
    if (FILTER.length === 0) return true;
    const role = roleOf(el).toLowerCase();
    const tag = el.tagName.toLowerCase();
    const name = (named(el)[0] || "").toLowerCase();
    for (const term of FILTER) {
      if (role.includes(term) || tag.includes(term) || name.includes(term)) return true;
    }
    return false;
  };
  const q = (text) => JSON.stringify(text);
  // Unique for whoever reads it back: a test's locator looks inside open
  // shadow roots too, so a second match there counts.
  const uniqueCss = (css) => { try { return deepAll(document, css).length === 1; } catch { return false; } };
  const names = (css, el) => { try { const found = matchAll(css); return found.length === 1 && found[0] === el; } catch { return false; } };
  // A Playwright locator a test could keep, strongest signal first. It is a
  // suggestion: roles and names here approximate the accessibility tree.
  const locatorOf = (el, role, name, source) => {
    const testId = el.getAttribute("data-testid");
    if (testId) return "getByTestId(" + q(testId) + ")";
    if (name && role !== "generic" && (source === "aria" || source === "label" || source === "text")) {
      return "getByRole(" + q(role) + ", { name: " + q(name) + ", exact: true })";
    }
    if (name && source === "placeholder") return "getByPlaceholder(" + q(name) + ", { exact: true })";
    if (name && source === "alt") return "getByAltText(" + q(name) + ", { exact: true })";
    if (name && source === "title") return "getByTitle(" + q(name) + ", { exact: true })";
    if (el.id && uniqueCss("#" + CSS.escape(el.id))) return "locator(" + q("#" + CSS.escape(el.id)) + ")";
    for (const attr of ["data-test", "data-test-id", "data-qa", "name"]) {
      const v = el.getAttribute(attr);
      const css = v ? el.tagName.toLowerCase() + "[" + attr + "=" + q(v) + "]" : "";
      if (css && uniqueCss(css)) return "locator(" + q(css) + ")";
    }
    return "";
  };
  // A short CSS selector the action tools accept, when one is unique.
  // Inside a component whose parts repeat on the page, it goes through the host.
  const cssOf = (el) => {
    const options = [];
    if (el.id) options.push("#" + CSS.escape(el.id));
    for (const attr of ["data-testid", "data-test", "data-test-id", "data-qa", "name"]) {
      const v = el.getAttribute(attr);
      if (v) options.push(el.tagName.toLowerCase() + "[" + attr + "=" + q(v) + "]");
    }
    for (const css of options) if (names(css, el)) return css;
    if (shadowOf(el) && el.localName.includes("-") && names(el.localName, el)) return el.localName;
    const root = el.getRootNode();
    const host = options.length > 0 && root instanceof ShadowRoot ? cssOf(root.host) : "";
    if (host) for (const css of options) if (names(host + " >>> " + css, el)) return host + " >>> " + css;
    return "";
  };
  const visible = (el) => {
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return false;
    // A closed <details> keeps the size of what it hides.
    if (el.checkVisibility && !el.checkVisibility()) return false;
    const style = getComputedStyle(el);
    if (style.visibility === "hidden" || style.display === "none") return false;
    if (style.opacity === "0") return false;
    return true;
  };
  const elements = [];
  const elementNodes = [];
  const push = (el, isHiddenFile = false, index = elements.length + 1) => {
    const ref = (PREFIX ? PREFIX + ":" : "") + "e" + index;
    el.setAttribute(REF, ref);
    const tag = el.tagName.toLowerCase();
    const [name, source] = named(el);
    const type = tag === "input" ? (el.getAttribute("type") || "text").toLowerCase() : undefined;
    const disabled = el.disabled === true || el.getAttribute("aria-disabled") === "true";
    const row = { ref, role: roleOf(el), tag };
    if (name) row.name = name;
    if (LOCATORS) {
      const locator = locatorOf(el, row.role, name, source);
      if (locator) row.locator = locator;
      const css = cssOf(el);
      if (css) row.css = css;
    }
    if (type) row.type = type;
    if (type === "file") {
      const accept = el.getAttribute("accept");
      if (accept && accept.trim()) row.accept = accept.trim().slice(0, 120);
      if (el.multiple) row.multiple = true;
      if (isHiddenFile) row.hidden = true;
    }
    if (disabled) row.disabled = true;
    if (tag === "input" && (type === "checkbox" || type === "radio") && el.checked === true) row.checked = true;
    elements.push(row);
    elementNodes.push(el);
  };
  const scope = rootEl || document;
  let primaryTotal = 0;
  let kept = 0;
  const primaryEls = new Set();
  const primaryAncestors = new Set();
  for (const el of deepAll(scope, SELECTOR)) {
    const isFileInput = el.tagName.toLowerCase() === "input" && (el.getAttribute("type") || "").toLowerCase() === "file";
    const isShown = visible(el);
    if (!isShown && !isFileInput) continue;
    primaryEls.add(el);
    for (let n = parentOf(el); n && n !== document.documentElement; n = parentOf(n)) primaryAncestors.add(n);
    if (!matchesFilter(el)) continue;
    primaryTotal += 1;
    const index = primaryTotal;
    if (index <= OFFSET) continue;
    if (kept >= MAX) continue;
    push(el, isFileInput && !isShown, index);
    kept += 1;
  }
  let total = primaryTotal;
  let complete = false;
  let more = kept >= MAX && primaryTotal > OFFSET + kept;
  // Custom controls often have no role, no <button>, no href — just a div
  // or li with a click handler and cursor: pointer. Without a ref the model
  // can only reach them through evaluate_script or a hand-written selector,
  // so also pick up visible elements that style themselves as clickable or
  // carry a JS onclick property (the attribute form is in SELECTOR already).
  // Skip anything inside an existing ref and wrappers that contain one, and
  // reject huge text blocks (a page-wide pointer cursor must not swallow its
  // navigation into one giant "control").
  const customEls = new Set();
  const insideCandidate = (el) => {
    for (let n = el; n && n !== document.documentElement; n = parentOf(n)) {
      if (primaryEls.has(n) || customEls.has(n)) return true;
    }
    return false;
  };
  let stopped = false;
  const candidates = deepAll(rootEl || document.body || document, "*");
  for (const el of candidates) {
    if (closestOf(el, "[" + REF + "]")) continue;
    if (primaryEls.has(el) || primaryAncestors.has(el) || customEls.has(el)) continue;
    const labelled = el.getAttribute("aria-label") !== null || el.getAttribute("aria-labelledby") !== null;
    if (!labelled) {
      const text = (el.textContent || (noShadow ? "" : visibleText(el))).trim();
      if (!text || text.length > 400) continue;
    }
    if (typeof el.onclick !== "function" && getComputedStyle(el).cursor !== "pointer") continue;
    if (!visible(el)) continue;
    if (insideCandidate(el)) continue;
    const ownText = textOf(el).trim();
    if (ownText.length > 240) continue;
    if (!named(el)[0]) continue;
    customEls.add(el);
    if (!matchesFilter(el)) continue;
    total += 1;
    const index = total;
    if (index <= OFFSET) continue;
    if (kept >= MAX) {
      more = true;
      stopped = true;
      break;
    }
    push(el, false, index);
    kept += 1;
  }
  if (!stopped) complete = true;
  // Disambiguate duplicate (role, name) controls automatically by attaching the
  // nearest row/card/section text snippet; in "with-text" mode attach context
  // to every control.
  const contextOf = (el, ownName, limit) => {
    const own = (ownName || "").trim();
    const parent = parentOf(el);
    const rowLike = closestOf(el, "tr,li,[role='row'],[role='listitem'],article,section,fieldset,form,dl");
    const candidates = rowLike ? [rowLike, parent] : [parent, parent && parentOf(parent)];
    for (const node of candidates) {
      if (!node || node === document.body || node === document.documentElement) continue;
      if (rootEl && (node === rootEl || !inside(rootEl, node))) continue;
      let raw = textOf(node).replace(/\\s+/g, " ").trim();
      if (!raw) continue;
      if (own && raw === own) continue;
      if (own && raw.includes(own)) {
        const cleaned = raw.split(own).join(" ").replace(/\\s+/g, " ").trim();
        if (cleaned) raw = cleaned;
      }
      if (raw) return raw.slice(0, limit);
    }
    return "";
  };
  const dupCounts = new Map();
  for (const row of elements) {
    if (!row.name) continue;
    const key = row.role + "\\0" + row.name;
    dupCounts.set(key, (dupCounts.get(key) || 0) + 1);
  }
  for (let i = 0; i < elements.length; i++) {
    const row = elements[i];
    const isDup = row.name && (dupCounts.get(row.role + "\\0" + row.name) || 0) >= 2;
    if (isDup || DETAIL === "with-text") {
      const ctx = contextOf(elementNodes[i], row.name, DETAIL === "with-text" ? 60 : 40);
      if (ctx) row.context = ctx;
    }
  }
  if (LOCATORS) {
    const seen = new Map();
    for (const row of elements) {
      if (!row.locator) continue;
      const list = seen.get(row.locator) || [];
      list.push(row);
      seen.set(row.locator, list);
    }
    for (const [locator, rows] of seen) {
      if (rows.length > 1) rows.forEach((row, i) => { row.locator = locator + ".nth(" + i + ")"; });
    }
  }
  const remainingKnown = complete
    ? Math.max(0, total - OFFSET - kept)
    : primaryTotal > OFFSET + kept
      ? primaryTotal - OFFSET - kept
      : undefined;
  return {
    url: location.href,
    title: document.title,
    doc,
    visibilityState: document.visibilityState,
    elements,
    offset: OFFSET,
    more: complete ? false : more || (typeof remainingKnown === "number" && remainingKnown > 0),
    ...(typeof remainingKnown === "number" ? { remaining: remainingKnown } : {}),
    ...(complete ? { total } : {}),
    truncated: typeof remainingKnown === "number" ? remainingKnown : (more ? 1 : 0),
  };
})()`;
}

/** Current document id, or "" before any snapshot created one. */
export const currentDocExpression = `(window.__strataDocId || "")`;

export const pageStateExpression = `({ url: location.href, title: document.title, doc: (window.__strataDocId || ""), ready: document.readyState })`;

export const scrollInfoExpression = `({ scrollY: window.scrollY, scrollX: window.scrollX })`;

/** An element named by a snapshot ref, a CSS selector, or visible text. */
export type Target = { ref: string } | { selector: string } | { text: string; exact?: boolean };

/**
 * Source for `resolve()`, shared by every action.
 *
 * A ref that is gone means the document moved on: not worth waiting for. A
 * selector or text query that matches nothing yet may match in a moment
 * (auto-wait); one that matches several is a mistake to report, never a guess.
 */
function resolver(target: Target): string {
  return `${SHADOW_DOM_SOURCE}
  const TARGET = ${JSON.stringify(target)};
  const visible = (el) => {
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return false;
    if (el.checkVisibility && !el.checkVisibility()) return false;
    const style = getComputedStyle(el);
    return style.visibility !== "hidden" && style.display !== "none" && style.opacity !== "0";
  };
  const describe = (el) => {
    const id = el.id ? "#" + el.id : "";
    const cls = typeof el.className === "string" && el.className.trim() ? "." + el.className.trim().split(/\\s+/).slice(0, 2).join(".") : "";
    return "<" + el.tagName.toLowerCase() + id + cls + ">";
  };
  const resolve = () => {
    if (TARGET.ref) {
      const doc = window.__strataDocId || "";
      if (!doc) return { why: "no snapshot for this document" };
      const el = matchAll('[data-strata-ref="' + TARGET.ref + '"]')[0];
      return el ? { el, doc } : { why: "not on the page (the snapshot is stale)" };
    }
    if (typeof TARGET.text === "string") {
      const want = TARGET.text.replace(/\\s+/g, " ").trim();
      const exact = TARGET.exact === true;
      const matches = [];
      const nodes = deepAll(document, "button,a,input,label,[role],li,span,div,td,th,p,h1,h2,h3,h4,h5,h6,summary");
      for (const el of nodes) {
        if (!visible(el)) continue;
        const tag = el.tagName.toLowerCase();
        let txt = "";
        if (tag === "input") {
          const t = (el.getAttribute("type") || "").toLowerCase();
          if (t === "button" || t === "submit" || t === "reset") txt = el.getAttribute("value") || "";
          else txt = el.getAttribute("aria-label") || el.getAttribute("placeholder") || "";
        } else {
          txt = textOf(el) || el.getAttribute("aria-label") || "";
        }
        const norm = txt.replace(/\\s+/g, " ").trim();
        if (!norm) continue;
        if (exact ? norm === want : norm.includes(want)) matches.push(el);
      }
      const narrow = matches.filter((el) => !matches.some((other) => other !== el && inside(el, other)));
      const dedup = [];
      for (const el of narrow) {
        const interactive = closestOf(el, "button,a,[role='button'],[role='link'],[role='menuitem'],[role='tab'],[role='option'],summary");
        const pick = interactive && matches.includes(interactive) ? interactive : el;
        if (!dedup.includes(pick)) dedup.push(pick);
      }
      if (dedup.length === 0) return { why: "no visible element matches text " + JSON.stringify(want), retry: true };
      if (dedup.length > 1) return { why: "text " + JSON.stringify(want) + " matches " + dedup.length + " elements; pass exact: true, selector, or ref" };
      return { el: dedup[0], doc: window.__strataDocId || "" };
    }
    let list;
    try { list = matchAll(TARGET.selector); } catch (e) { return { why: "invalid selector: " + (e && e.message) }; }
    if (list.length === 0) return { why: "no element matches " + TARGET.selector, retry: true };
    if (list.length > 1) return { why: TARGET.selector + " matches " + list.length + " elements; make it unique" };
    return { el: list[0], doc: window.__strataDocId || "" };
  };`;
}

/**
 * Where a trusted click would land, after scrolling the element into view.
 *
 * `retry: true` marks a state that may pass in a moment — not visible yet,
 * disabled, covered by an overlay, a selector with no match. When `force` is
 * true, occlusion checks are skipped so custom overlays and continuously
 * animating elements can still be clicked.
 */
export const DRAG_PROBE_EXPRESSION = `(() => {
  const w = window;
  if (!w.__strataDragProbe) {
    const s = { drops: 0, dragstarts: 0 };
    Object.defineProperty(w, "__strataDragProbe", { value: s, configurable: true });
    document.addEventListener("dragstart", () => { s.dragstarts += 1; }, true);
    document.addEventListener("drop", () => { s.drops += 1; }, true);
  }
  return { drops: w.__strataDragProbe.drops, dragstarts: w.__strataDragProbe.dragstarts };
})()`;

export function boxExpression(
  target: Target,
  scroll = true,
  force = false,
  position?: { x: number; y: number },
): string {
  return `(() => {
  ${resolver(target)}
  const FORCE = ${JSON.stringify(force)};
  const POS = ${JSON.stringify(position ?? null)};
  const found = resolve();
  if (!found.el) return { ok: false, why: found.why, retry: !!found.retry };
  const el = found.el;
  if (!FORCE && (el.disabled === true || el.getAttribute("aria-disabled") === "true")) return { ok: false, why: "the element is disabled", retry: true };
  if (!visible(el)) return { ok: false, why: "the element is not visible", retry: true };
  ${scroll ? 'el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });' : ""}
  const rect = el.getBoundingClientRect();
  const x = POS ? rect.left + POS.x : rect.left + rect.width / 2;
  const y = POS ? rect.top + POS.y : rect.top + rect.height / 2;
  ${scroll ? "" : 'if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) return { ok: false, why: "the element is outside the viewport", retry: false };'}
  if (!FORCE) {
    // The document only names a component's host; ask each root for what is
    // really on top inside it.
    let hit = document.elementFromPoint(x, y);
    while (hit && shadowOf(hit)) {
      const inner = shadowOf(hit).elementFromPoint(x, y);
      if (!inner || inner.getRootNode() !== shadowOf(hit)) break;
      hit = inner;
    }
    if (hit && !inside(el, hit)) {
      const label = closestOf(hit, "label");
      if (!(label && label.control === el)) {
        return { ok: false, why: "another element would receive the click: " + describe(hit), retry: true };
      }
    }
  }
  return { ok: true, doc: found.doc, x, y, left: rect.left, top: rect.top, w: rect.width, h: rect.height };
})()`;
}

/** Read a scrollable container's scroll offsets after wheel scrolling. */
export function containerScrollInfoExpression(target: Target): string {
  return `(() => {
  ${resolver(target)}
  const found = resolve();
  if (!found.el) return { scrollTop: 0, scrollLeft: 0 };
  return { scrollTop: found.el.scrollTop, scrollLeft: found.el.scrollLeft };
})()`;
}

/**
 * Passive transient-text observer installed on attach and on new documents.
 *
 * Watches toast/snackbar/alert/aria-live containers via MutationObserver and
 * forwards appearing/mutated notice text to the extension via the registered
 * CDP Runtime binding `__strataTextEvent` (no console pollution, survives
 * redirects because the extension holds the ring buffer).
 */
export const TEXT_OBSERVER_SCRIPT = `(() => {
  if (window.__strataTextObserverInstalled) return;
  window.__strataTextObserverInstalled = true;${SHADOW_DOM_SOURCE}
  const ALERT_SEL = "[role='alert'],[role='alertdialog']";
  const LIVE_SEL = "[aria-live='polite'],[aria-live='assertive'],[role='status']";
  const TOAST_SEL = [
    ".el-message", ".el-notification",
    ".ant-message", ".ant-notification",
    ".arco-message", ".arco-notification",
    ".n-message", ".n-notification",
    ".MuiSnackbar-root", ".MuiAlert-root",
    ".cdk-overlay-container",
    "[data-sonner-toast]", "[data-radix-toast-viewport]",
    "[class*='toast' i]", "[class*='snackbar' i]"
  ].join(",");
  const ALL_SEL = ALERT_SEL + "," + LIVE_SEL + "," + TOAST_SEL;
  const lastByEl = new WeakMap();
  const pending = [];
  let flushTimer = null;
  const flushPending = () => {
    if (typeof window.__strataTextEvent !== "function") return false;
    while (pending.length > 0) {
      try {
        window.__strataTextEvent(pending.shift());
      } catch {
        // Ignore host binding errors if the debugger detached mid-flush.
      }
    }
    if (flushTimer !== null) {
      clearInterval(flushTimer);
      flushTimer = null;
    }
    return true;
  };
  const sendPayload = (payload) => {
    if (typeof window.__strataTextEvent === "function") {
      flushPending();
      try {
        window.__strataTextEvent(payload);
      } catch {
        // Ignore host binding errors if the debugger detached mid-send.
      }
      return;
    }
    if (pending.length < 50) pending.push(payload);
    if (flushTimer === null) {
      let tries = 0;
      flushTimer = setInterval(() => {
        if (flushPending() || ++tries >= 40) {
          clearInterval(flushTimer);
          flushTimer = null;
        }
      }, 50);
    }
  };
  const classify = (el) => {
    if (!el || !el.matches) return null;
    if (el.matches(ALERT_SEL)) return "alert";
    if (el.matches(LIVE_SEL)) return "aria-live";
    if (el.matches(TOAST_SEL)) return "toast";
    return null;
  };
  const emit = (el, kind, fromAttr, batchSeen) => {
    if (!el) return;
    if (batchSeen && batchSeen.has(el)) return;
    const text = textOf(el).replace(/\\s+/g, " ").trim();
    if (!text || text.length > 1000) return;
    const now = Date.now();
    const prev = lastByEl.get(el);
    if (fromAttr && prev && prev.kind === kind && prev.text === text) return;
    if (!fromAttr && prev && prev.kind === kind && prev.text === text && now - prev.ts < 50) return;
    if (batchSeen) batchSeen.add(el);
    lastByEl.set(el, { kind, text, ts: now });
    sendPayload(JSON.stringify({ kind, text, ts: now, url: location.href }));
  };
  const inspect = (node, fromAttr, batchSeen) => {
    const el = node && node.nodeType === 1 ? node : node ? parentOf(node) : null;
    if (!el || !el.closest) return;
    const host = closestOf(el, ALL_SEL);
    if (host) {
      const kind = classify(host);
      if (kind) emit(host, kind, fromAttr, batchSeen);
      return;
    }
    if (el.querySelectorAll) {
      const hits = deepAll(el, ALL_SEL);
      for (let i = 0; i < hits.length && i < 10; i++) {
        const hit = hits[i];
        const kind = classify(hit);
        if (kind) emit(hit, kind, fromAttr, batchSeen);
      }
    }
  };
  const scanExisting = () => {
    if (!document || !document.querySelectorAll) return;
    const batchSeen = new Set();
    const hits = deepAll(document, ALL_SEL);
    for (let i = 0; i < hits.length && i < 20; i++) {
      const hit = hits[i];
      const kind = classify(hit);
      if (kind) emit(hit, kind, false, batchSeen);
    }
  };
  const OBSERVED = {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["role", "aria-live", "class"],
  };
  // A MutationObserver stops at a shadow boundary, so each open root needs its
  // own registration. A component not defined yet gets its root later.
  const observedRoots = new WeakSet();
  const awaitedTags = new Set();
  const watchRoots = (from) => {
    for (const root of openRoots(from)) {
      noShadow = false;
      if (observedRoots.has(root)) continue;
      observedRoots.add(root);
      observer.observe(root, OBSERVED);
    }
    const undefinedIn = Array.from(from.querySelectorAll(":not(:defined)"));
    if (from.matches && from.matches(":not(:defined)")) undefinedIn.push(from);
    for (const el of undefinedIn) {
      const tag = el.localName;
      if (awaitedTags.has(tag) || !tag.includes("-")) continue;
      awaitedTags.add(tag);
      customElements.whenDefined(tag).then(() => {
        for (const late of deepAll(document, tag)) {
          if (!shadowOf(late) || observedRoots.has(shadowOf(late))) continue;
          watchRoots(late);
          inspect(late, false, new Set());
        }
      }).catch(() => {});
    }
  };
  const observer = new MutationObserver((records) => {
    const batchSeen = new Set();
    for (const rec of records) {
      if (rec.type !== "childList") continue;
      for (const added of rec.addedNodes) if (added.nodeType === 1) watchRoots(added);
    }
    for (const rec of records) {
      if (rec.type === "characterData") {
        inspect(rec.target, false, batchSeen);
      } else if (rec.type === "attributes") {
        inspect(rec.target, true, batchSeen);
      } else if (rec.addedNodes && rec.addedNodes.length > 0) {
        for (const added of rec.addedNodes) inspect(added, false, batchSeen);
      }
    }
  });
  // Observe document directly at document-start (when documentElement is still
  // null) so SSR flash banners and parse-time inline scripts before
  // DOMContentLoaded are captured.
  observer.observe(document, OBSERVED);
  watchRoots(document);
  if (document.readyState !== "loading") {
    scanExisting();
  } else {
    document.addEventListener("DOMContentLoaded", () => { flushPending(); watchRoots(document); }, { once: true });
  }
})();`;

/**
 * Replace a field's value the way a person typing would.
 *
 * With `probe` it only reports whether the field is ready and touches nothing,
 * so a dialog answer can be armed for the fill itself and not for the wait.
 */
export function fillExpression(target: Target, text: string, probe = false): string {
  return `(() => {
  ${resolver(target)}
  const text = ${JSON.stringify(text)};
  const found = resolve();
  if (!found.el) return { ok: false, why: found.why, retry: !!found.retry };
  const el = found.el;
  if (el.disabled === true || el.readOnly === true || el.getAttribute("aria-disabled") === "true") {
    return { ok: false, why: "the element is disabled or read-only", retry: true };
  }
  if (!visible(el)) return { ok: false, why: "the element is not visible", retry: true };
  ${probe ? "return { ok: true, doc: found.doc };" : ""}
  el.focus();
  const tag = el.tagName.toLowerCase();
  if (tag === "select") {
    const option = Array.from(el.options).find((o) => o.label === text || o.text === text || o.value === text);
    if (!option) return { ok: false, why: "no option called " + text };
    el.value = option.value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return { ok: true, doc: found.doc };
  }
  if (el.isContentEditable) {
    el.textContent = text;
    el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertReplacementText", data: text }));
    return { ok: true, doc: found.doc, contenteditable: true, paragraphs: text.trim() ? 1 : 0 };
  }
  if (!(el instanceof HTMLInputElement) && !(el instanceof HTMLTextAreaElement)) {
    return { ok: false, why: "the element is not a text field, select or contenteditable" };
  }
  if (el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio")) {
    return { ok: false, why: "use browser_click_element for a checkbox or radio button" };
  }
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value");
  if (setter && setter.set) setter.set.call(el, text);
  else el.value = text;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return { ok: true, doc: found.doc };
})()`;
}

/**
 * Paste sanitized rich HTML into a contenteditable editor through a synthetic
 * paste event carrying text/html (the path Quill's Clipboard module uses).
 * Focuses the target, selects all when replace is true, waits briefly for the
 * editor to apply the paste, and reports paragraph/list counts and innerHTML.
 * `content` comes from cleanHtml.
 */
export function insertHtmlExpression(
  target: Target,
  content: { safe: string; plain: string },
  replace: boolean,
  waitMs: number,
  at: "caret" | "end" | "new-block" = "caret",
): string {
  return `(async () => {
  ${resolver(target)}
  const safe = ${JSON.stringify(content.safe)};
  const plain = ${JSON.stringify(content.plain)};
  const REPLACE = ${JSON.stringify(replace)};
  const WAIT_MS = ${JSON.stringify(Math.max(0, Math.floor(waitMs)))};
  const AT = ${JSON.stringify(at)};
  const found = resolve();
  if (!found.el) return { ok: false, why: found.why, retry: !!found.retry };
  const el = found.el;
  const attr = el.getAttribute("contenteditable");
  if (!(el.isContentEditable === true || (attr !== null && attr.toLowerCase() !== "false"))) {
    return { ok: false, why: "the target is not a contenteditable element", retry: false };
  }
  if (el.getAttribute("aria-disabled") === "true" || el.getAttribute("aria-readonly") === "true") {
    return { ok: false, why: "the element is disabled or read-only", retry: true };
  }
  const rect = el.getBoundingClientRect();
  const style = getComputedStyle(el);
  if (!rect.width || !rect.height || style.visibility === "hidden" || style.display === "none" || style.opacity === "0") {
    return { ok: false, why: "the element is not visible", retry: true };
  }
  const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
  el.focus();
  // Seen from the document, a selection inside a component is only its host.
  const tree = el.getRootNode();
  const selection = tree.getSelection ? tree.getSelection() : window.getSelection();
  const isEmptySpacer = (node) =>
    Boolean(node) &&
    node.nodeType === 1 &&
    !(node.innerText || node.textContent || "").trim() &&
    !node.querySelector("img,hr,table,pre,ul,ol,blockquote");
  let addedSpacer = null;
  let targetSpacer = null;
  if (!REPLACE && AT === "new-block") {
    const hasContent =
      (el.innerText || el.textContent || "").trim().length > 0 ||
      el.querySelector("img,hr,table,pre,ul,ol,blockquote") !== null;
    if (hasContent) {
      const last = el.lastElementChild;
      if (last && last.tagName === "P" && isEmptySpacer(last)) {
        targetSpacer = last;
      } else {
        const p = document.createElement("p");
        p.appendChild(document.createElement("br"));
        el.appendChild(p);
        addedSpacer = p;
        targetSpacer = p;
        await sleep(20);
      }
    }
  }
  if (selection) {
    const range = document.createRange();
    let hasRangeInside = false;
    if (selection.rangeCount > 0) {
      const current = selection.getRangeAt(0);
      hasRangeInside = el.contains(current.commonAncestorContainer) || current.commonAncestorContainer === el;
    }
    if (REPLACE) {
      range.selectNodeContents(el);
      selection.removeAllRanges();
      selection.addRange(range);
    } else if (targetSpacer && targetSpacer.isConnected) {
      range.selectNodeContents(targetSpacer);
      range.collapse(true);
      selection.removeAllRanges();
      selection.addRange(range);
    } else if (AT === "end" || AT === "new-block" || !hasRangeInside) {
      range.selectNodeContents(el);
      range.collapse(false);
      selection.removeAllRanges();
      selection.addRange(range);
    }
  }
  const before = el.innerHTML;
  const data = new DataTransfer();
  data.setData("text/html", safe);
  data.setData("text/plain", plain);
  let pasteEvent;
  try {
    pasteEvent = new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true, composed: true });
  } catch (error) {
    pasteEvent = new Event("paste", { bubbles: true, cancelable: true, composed: true });
  }
  if (!pasteEvent.clipboardData) {
    try { Object.defineProperty(pasteEvent, "clipboardData", { value: data }); } catch { /* read-only in some engines */ }
  }
  el.dispatchEvent(pasteEvent);
  const handled = pasteEvent.defaultPrevented === true;
  let fallback = false;
  if (!handled) {
    try {
      fallback = document.execCommand("insertHTML", false, safe) === true;
    } catch (error) {
      fallback = false;
    }
  }
  const applied = handled || fallback;
  if (applied) {
    await sleep(25);
    const deadline = Date.now() + WAIT_MS;
    while (Date.now() < deadline && el.innerHTML === before) await sleep(50);
    if (el.innerHTML !== before) await sleep(80);
  }
  const changed = el.innerHTML !== before;
  if (addedSpacer && addedSpacer.isConnected && isEmptySpacer(addedSpacer)) {
    addedSpacer.remove();
  }
  const htmlOut = el.innerHTML;
  const BLOCKS = "p,blockquote,pre,h1,h2,h3,h4,h5,h6,div,td,th,dt,dd";
  const ALL_BLOCKS = BLOCKS + ",li,ul,ol";
  let paragraphs = 0;
  for (const block of Array.from(el.querySelectorAll(BLOCKS))) {
    if (block.querySelector(ALL_BLOCKS)) continue;
    if ((block.innerText || block.textContent || "").trim()) paragraphs += 1;
  }
  let listItems = 0;
  for (const item of Array.from(el.querySelectorAll("li"))) {
    if (item.querySelector("ul,ol,li")) continue;
    if ((item.innerText || item.textContent || "").trim()) listItems += 1;
  }
  if (paragraphs === 0 && listItems === 0 && (el.innerText || el.textContent || "").trim()) paragraphs = 1;
  return {
    ok: true,
    doc: found.doc,
    handled,
    fallback,
    changed,
    paragraphs,
    listItems,
    lists: el.querySelectorAll("ul,ol").length,
    html: htmlOut.slice(0, 20000),
    htmlChars: htmlOut.length,
  };
})()`;
}

export function pasteSecretExpression(target: Target, secret: string, replace: boolean): string {
  return `(async () => {
  ${resolver(target)}
  const SECRET = ${JSON.stringify(secret)};
  const REPLACE = ${JSON.stringify(replace)};
  const found = resolve();
  if (!found.el) return { ok: false, why: found.why, retry: !!found.retry };
  const el = found.el;
  const input = el instanceof HTMLInputElement;
  const textarea = el instanceof HTMLTextAreaElement;
  const contenteditable = el.isContentEditable === true;
  if (!input && !textarea && !contenteditable) return { ok: false, why: "the target is not editable", retry: false };
  if (input && !["text", "password", "search", "url", "tel"].includes((el.type || "text").toLowerCase())) {
    return { ok: false, why: "this input type cannot receive a text secret", retry: false };
  }
  if (el.disabled === true || el.readOnly === true || el.getAttribute("aria-disabled") === "true" || el.getAttribute("aria-readonly") === "true") {
    return { ok: false, why: "the element is disabled or read-only", retry: true };
  }
  const rect = el.getBoundingClientRect();
  const style = getComputedStyle(el);
  if (!rect.width || !rect.height || style.visibility === "hidden" || style.display === "none") {
    return { ok: false, why: "the element is not visible", retry: true };
  }
  el.focus();
  if (REPLACE && (input || textarea)) el.setSelectionRange(0, el.value.length);
  if (REPLACE && contenteditable) {
    const tree = el.getRootNode();
    const selection = tree.getSelection ? tree.getSelection() : window.getSelection();
    if (selection) {
      const range = document.createRange();
      range.selectNodeContents(el);
      selection.removeAllRanges();
      selection.addRange(range);
    }
  }
  const data = new DataTransfer();
  data.setData("text/plain", SECRET);
  let event;
  try {
    event = new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true, composed: true });
  } catch {
    event = new Event("paste", { bubbles: true, cancelable: true, composed: true });
  }
  if (!event.clipboardData) {
    try { Object.defineProperty(event, "clipboardData", { value: data }); } catch { /* read-only in some engines */ }
  }
  el.dispatchEvent(event);
  const handled = event.defaultPrevented === true;
  let fallback = false;
  if (!handled) {
    try { fallback = document.execCommand("insertText", false, SECRET) === true; } catch { /* execCommand unsupported */ }
  }
  return { ok: true, doc: found.doc, handled, fallback };
})()`;
}

/** Set a checkbox or radio button to a desired checked state with input/change events. */
export function setCheckedExpression(target: Target, checked: boolean): string {
  return `(() => {
  ${resolver(target)}
  const WANT = ${JSON.stringify(checked)};
  const found = resolve();
  if (!found.el) return { ok: false, why: found.why, retry: !!found.retry };
  const el = found.el;
  if (el.disabled === true || el.getAttribute("aria-disabled") === "true") {
    return { ok: false, why: "the element is disabled", retry: true };
  }
  if (!visible(el)) return { ok: false, why: "the element is not visible", retry: true };
  if (el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio")) {
    if (el.checked !== WANT) {
      el.focus();
      // Native click fires the full browser click -> input -> change sequence
      // required by React controlled checkboxes/radios (which track value via
      // _valueTracker and synthesize onChange from click).
      if (el.type === "checkbox" || WANT === true) {
        el.click();
      }
      if (el.checked !== WANT) {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "checked");
        if (setter && setter.set) setter.set.call(el, WANT);
        else el.checked = WANT;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
      }
    }
    return { ok: true, doc: found.doc, checked: el.checked };
  }
  const role = el.getAttribute("role");
  if (role === "checkbox" || role === "switch" || role === "radio") {
    const current = el.getAttribute("aria-checked") === "true";
    if (current !== WANT) el.click();
    return { ok: true, doc: found.doc, checked: WANT };
  }
  return { ok: false, why: "the element is not a checkbox, radio, or switch" };
})()`;
}

/** Focus an element so a key press lands in it. */
export function focusExpression(target: Target): string {
  return `(() => {
  ${resolver(target)}
  const found = resolve();
  if (!found.el) return { ok: false, why: found.why, retry: !!found.retry };
  found.el.focus();
  return { ok: true, doc: found.doc };
})()`;
}

/**
 * Focus a field and select its current content so typing replaces it.
 *
 * With `newlines` the text to type has line breaks. Each is an Enter key, and
 * in a single-line input that submits the form, so refuse it there.
 */
export function focusSelectExpression(target: Target, newlines = false): string {
  return `(() => {
  ${resolver(target)}
  const found = resolve();
  if (!found.el) return { ok: false, why: found.why, retry: !!found.retry };
  const el = found.el;
  if (el.disabled === true || el.getAttribute("aria-disabled") === "true") return { ok: false, why: "the element is disabled", retry: true };
  if (el.readOnly === true) return { ok: false, why: "the element is read-only", retry: true };
  if (!visible(el)) return { ok: false, why: "the element is not visible", retry: true };
  ${
    newlines
      ? `if (el instanceof HTMLInputElement) {
    return { ok: false, why: "a line break in a single-line input would press Enter and could submit the form; remove it, or press Enter with browser_press_key when that is wanted", retry: false };
  }`
      : ""
  }
  el.focus();
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    if (el instanceof HTMLInputElement) {
      const type = (el.getAttribute("type") || "text").toLowerCase();
      if (!["text", "search", "url", "tel", "password", "email"].includes(type)) {
        return {
          ok: false,
          why: "keys mode needs a text-selectable input or contenteditable (input type " + type + " is not supported; use mode 'text')",
          retry: false,
        };
      }
    }
    try {
      el.select();
    } catch (error) {
      return { ok: false, why: "the field does not support text selection (use mode 'text' instead of 'keys')", retry: false };
    }
    const isEmail = el instanceof HTMLInputElement && (el.getAttribute("type") || "text").toLowerCase() === "email";
    if (!isEmail && (el.selectionStart !== 0 || el.selectionEnd !== el.value.length)) {
      return { ok: false, why: "the field does not support text selection (use mode 'text' instead of 'keys')", retry: false };
    }
  } else if (el.isContentEditable) {
    const range = document.createRange();
    range.selectNodeContents(el);
    const tree = el.getRootNode();
    const selection = tree.getSelection ? tree.getSelection() : window.getSelection();
    if (selection) {
      selection.removeAllRanges();
      selection.addRange(range);
    }
  } else {
    return { ok: false, why: "the element is not a text field or contenteditable", retry: false };
  }
  return { ok: true, doc: found.doc };
})()`;
}

/**
 * The page's text (or sanitized HTML) for browser_read_text.
 *
 * innerText is what a reader sees: hidden nodes, scripts and input values
 * stay out. The HTML form drops scripts and styles and never carries a
 * password field's value attribute.
 */
export function readTextExpression(
  target: Target | undefined,
  format: "text" | "html",
  offset: number,
  maxChars: number,
): string {
  return `(() => {
  ${target ? resolver(target) : SHADOW_DOM_SOURCE + "const resolve = () => ({ el: document.body || document.documentElement, doc: '' });"}
  const found = resolve();
  if (!found.el) return { ok: false, why: found.why, retry: !!found.retry };
  const root = found.el;
  let text = "";
  if (${JSON.stringify(format)} === "html") {
    const DROP = "script,style,noscript,template";
    const scrubPassword = (input) => {
      if ((input.getAttribute("type") || "").toLowerCase() === "password") input.removeAttribute("value");
    };
    const cleanClone = (source) => {
      const clone = source.cloneNode(true);
      if (source.nodeType !== 1) return clone;
      // A clone leaves shadow roots behind; carry each one as the declarative
      // template that would create it.
      const shadows = [];
      if (!noShadow) {
        const copies = [clone, ...clone.querySelectorAll("*")];
        [source, ...source.querySelectorAll("*")].forEach((el, i) => {
          if (shadowOf(el)) shadows.push([copies[i], shadowOf(el)]);
        });
      }
      clone.querySelectorAll(DROP).forEach((node) => node.remove());
      if (clone.tagName.toLowerCase() === "input") scrubPassword(clone);
      clone.querySelectorAll("input").forEach(scrubPassword);
      clone.removeAttribute("data-strata-ref");
      clone.querySelectorAll("[data-strata-ref]").forEach((node) => node.removeAttribute("data-strata-ref"));
      for (const [copy, shadow] of shadows) {
        const template = document.createElement("template");
        template.setAttribute("shadowrootmode", "open");
        for (const child of shadow.childNodes) {
          if (child.nodeType !== 1 || !child.matches(DROP)) template.content.appendChild(cleanClone(child));
        }
        copy.prepend(template);
      }
      return clone;
    };
    text = cleanClone(root).outerHTML || "";
  } else {
    text = visibleText(root);
    text = text.replace(/[ \\t]+\\n/g, "\\n").replace(/\\n{3,}/g, "\\n\\n");
  }
  const offset = ${JSON.stringify(offset)};
  const max = ${JSON.stringify(maxChars)};
  return { ok: true, doc: found.doc, url: location.href, title: document.title, contentType: document.contentType, total: text.length, offset, text: text.slice(offset, offset + max) };
})()`;
}

export interface WaitConditions {
  text?: string;
  text_gone?: string;
  selector?: string;
  /** For selector: attached (default), detached, visible or hidden. */
  state?: "attached" | "detached" | "visible" | "hidden";
  url_contains?: string;
}

/** Probe a file input (visibility is NOT required because styled uploaders hide `<input type=file>`). */
export function fileInputProbeExpression(target: Target): string {
  return `(() => {
  ${resolver(target)}
  const found = resolve();
  if (!found.el) return { ok: false, why: found.why, retry: !!found.retry };
  const el = found.el;
  if (!(el instanceof HTMLInputElement) || (el.getAttribute("type") || "").toLowerCase() !== "file") {
    return { ok: false, why: "the target element is not an <input type=\\"file\\">", retry: false };
  }
  if (el.disabled === true || el.getAttribute("aria-disabled") === "true") {
    return { ok: false, why: "the file input is disabled", retry: true };
  }
  return {
    ok: true,
    doc: found.doc,
    multiple: el.multiple === true,
    accept: (el.getAttribute("accept") || "").trim(),
  };
})()`;
}

/** Return the target DOM element directly (for Runtime.evaluate with returnByValue: false). */
export function resolveElementExpression(target: Target): string {
  return `(() => {
  ${resolver(target)}
  const found = resolve();
  return found.el || null;
})()`;
}

/** Sample requestAnimationFrame for `durationMs` to detect background tab throttling. */
export function rafSampleExpression(durationMs = 200): string {
  return `new Promise((resolve) => {
  const duration = ${JSON.stringify(durationMs)};
  const start = performance.now();
  let prev = start;
  let frames = 0;
  let maxGap = 0;
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    const elapsed = Math.max(1, performance.now() - start);
    const fps = Math.round((frames * 1000) / elapsed);
    resolve({
      visibilityState: document.visibilityState,
      frames,
      elapsedMs: Math.round(elapsed),
      fps,
      maxGapMs: Math.round(Math.max(maxGap, performance.now() - prev)),
    });
  };
  const timer = setTimeout(finish, duration + 120);
  const tick = (now) => {
    if (done) return;
    frames += 1;
    const gap = now - prev;
    if (gap > maxGap) maxGap = gap;
    prev = now;
    if (now - start >= duration) {
      clearTimeout(timer);
      finish();
      return;
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
})`;
}

/** Boolean expression for browser_wait_for; all given conditions must hold. */
export function waitExpression(conditions: WaitConditions): string {
  const parts: string[] = [];
  const bodyText = `(document.body ? visibleText(document.body) : "")`;
  if (typeof conditions.selector === "string") {
    const el = `matchAll(${JSON.stringify(conditions.selector)})[0]`;
    const shown = `((el) => { if (!el) return false; const r = el.getBoundingClientRect(); if (!r.width || !r.height || (el.checkVisibility && !el.checkVisibility())) return false; const s = getComputedStyle(el); return s.visibility !== "hidden" && s.display !== "none" && s.opacity !== "0"; })`;
    const state = conditions.state ?? "attached";
    if (state === "attached") parts.push(`!!${el}`);
    else if (state === "detached") parts.push(`!${el}`);
    else if (state === "visible") parts.push(`${shown}(${el})`);
    else parts.push(`!${shown}(${el})`);
  }
  if (typeof conditions.text === "string") {
    parts.push(`${bodyText}.includes(${JSON.stringify(conditions.text)})`);
  }
  if (typeof conditions.text_gone === "string") {
    parts.push(`!${bodyText}.includes(${JSON.stringify(conditions.text_gone)})`);
  }
  if (typeof conditions.url_contains === "string") {
    parts.push(`location.href.includes(${JSON.stringify(conditions.url_contains)})`);
  }
  return `(() => {${SHADOW_DOM_SOURCE}
  return ${parts.length > 0 ? parts.join(" && ") : "false"};
})()`;
}
