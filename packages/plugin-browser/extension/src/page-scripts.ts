// The expressions the extension evaluates in a page through the debugger.
//
// They are plain source strings because Runtime.evaluate takes an expression.
// Keeping them in one module lets tests check the quoting without a browser
// and keeps the selector list in one place.
//
// A ref is a `data-strata-ref` attribute assigned by a snapshot. Refs are
// bound to the document: every snapshot stamps the window with a random doc
// id, and an action refuses a ref from another document.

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

/** Assign refs and return the interactive elements of the top document. */
export function snapshotExpression(maxElements: number): string {
  return `(() => {
  const REF = "data-strata-ref";
  const SELECTOR = ${JSON.stringify(SELECTOR)};
  const MAX = ${JSON.stringify(maxElements)};
  const doc = (window.__strataDocId ||= (globalThis.crypto && crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random()));
  document.querySelectorAll("[" + REF + "]").forEach((el) => el.removeAttribute(REF));
  const TAG_ROLE = { a: "link", button: "button", select: "combobox", textarea: "textbox", summary: "button" };
  const INPUT_ROLE = { button: "button", checkbox: "checkbox", radio: "radio", range: "slider", submit: "button", reset: "button", search: "searchbox" };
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
  const nameOf = (el) => {
    const direct = el.getAttribute("aria-label");
    if (direct && direct.trim()) return direct.trim().slice(0, 240);
    const by = el.getAttribute("aria-labelledby");
    if (by) {
      const text = by.split(/\\s+/)
        .map((id) => { const node = document.getElementById(id); return node && node.textContent ? node.textContent.trim() : ""; })
        .filter(Boolean).join(" ");
      if (text) return text.slice(0, 240);
    }
    const own = (el.innerText || el.textContent || "").trim();
    if (own) return own.replace(/\\s+/g, " ").slice(0, 240);
    const tag = el.tagName.toLowerCase();
    const type = tag === "input" ? (el.getAttribute("type") || "text").toLowerCase() : "";
    // A password field's value is never a name, and an ordinary input's
    // prefilled value is page data — use only the author-provided labels.
    if (tag === "input" && (type === "submit" || type === "button" || type === "reset")) {
      const value = el.getAttribute("value");
      if (value && value.trim()) return value.trim().slice(0, 240);
    }
    for (const attr of ["placeholder", "title", "alt", "name"]) {
      const v = el.getAttribute(attr);
      if (v && v.trim()) return v.trim().slice(0, 240);
    }
    return "";
  };
  const visible = (el) => {
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return false;
    const style = getComputedStyle(el);
    if (style.visibility === "hidden" || style.display === "none") return false;
    if (style.opacity === "0") return false;
    return true;
  };
  const elements = [];
  let found = 0;
  for (const el of document.querySelectorAll(SELECTOR)) {
    if (!visible(el)) continue;
    found += 1;
    if (elements.length >= MAX) continue;
    const ref = "e" + (elements.length + 1);
    el.setAttribute(REF, ref);
    const tag = el.tagName.toLowerCase();
    const name = nameOf(el);
    const type = tag === "input" ? (el.getAttribute("type") || "text").toLowerCase() : undefined;
    const disabled = el.disabled === true || el.getAttribute("aria-disabled") === "true";
    const row = { ref, role: roleOf(el), tag };
    if (name) row.name = name;
    if (type) row.type = type;
    if (disabled) row.disabled = true;
    if (tag === "input" && (type === "checkbox" || type === "radio") && el.checked === true) row.checked = true;
    elements.push(row);
  }
  return { url: location.href, title: document.title, doc, elements, truncated: Math.max(0, found - elements.length) };
})()`;
}

/** Current document id, or "" before any snapshot created one. */
export const currentDocExpression = `(window.__strataDocId || "")`;

export const pageStateExpression = `({ url: location.href, title: document.title, doc: (window.__strataDocId || ""), ready: document.readyState })`;

export const scrollInfoExpression = `({ scrollY: window.scrollY })`;

/** Find a ref's click point after scrolling it into view, for a trusted click. */
export function boxExpression(ref: string): string {
  return `(() => {
  const ref = ${JSON.stringify(ref)};
  const doc = window.__strataDocId || "";
  if (!doc) return { ok: false, why: "no snapshot for this document" };
  const el = document.querySelector('[data-strata-ref="' + ref + '"]');
  if (!el) return { ok: false, why: "not on the page" };
  if (el.disabled === true) return { ok: false, why: "the element is disabled" };
  el.scrollIntoView({ block: "center", inline: "center" });
  const rect = el.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return { ok: false, why: "the element is not visible" };
  const style = getComputedStyle(el);
  if (style.visibility === "hidden" || style.display === "none") return { ok: false, why: "the element is not visible" };
  return { ok: true, doc, x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
})()`;
}

/** Replace a field's value the way a person typing would. */
export function fillExpression(ref: string, text: string): string {
  return `(() => {
  const ref = ${JSON.stringify(ref)};
  const text = ${JSON.stringify(text)};
  const doc = window.__strataDocId || "";
  if (!doc) return { ok: false, why: "no snapshot for this document" };
  const el = document.querySelector('[data-strata-ref="' + ref + '"]');
  if (!el) return { ok: false, why: "not on the page" };
  if (el.disabled === true || el.readOnly === true || el.getAttribute("aria-disabled") === "true") {
    return { ok: false, why: "the element is disabled or read-only" };
  }
  el.focus();
  const tag = el.tagName.toLowerCase();
  if (tag === "select") {
    const option = Array.from(el.options).find((o) => o.label === text || o.text === text || o.value === text);
    if (!option) return { ok: false, why: "no option called " + text };
    el.value = option.value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return { ok: true, doc };
  }
  if (el.isContentEditable) {
    el.textContent = text;
    el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertReplacementText", data: text }));
    return { ok: true, doc };
  }
  let proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  if (el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio")) {
    return { ok: false, why: "use browser_click_element for a checkbox or radio button" };
  }
  const setter = Object.getOwnPropertyDescriptor(proto, "value");
  if (setter && setter.set) setter.set.call(el, text);
  else el.value = text;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return { ok: true, doc };
})()`;
}

/** Focus a ref so a key press lands in it. */
export function focusExpression(ref: string): string {
  return `(() => {
  const ref = ${JSON.stringify(ref)};
  const doc = window.__strataDocId || "";
  if (!doc) return { ok: false, why: "no snapshot for this document" };
  const el = document.querySelector('[data-strata-ref="' + ref + '"]');
  if (!el) return { ok: false, why: "not on the page" };
  el.focus();
  return { ok: true, doc };
})()`;
}

/** Boolean expression for browser_wait_for; all given conditions must hold. */
export function waitExpression(conditions: { text?: string; selector?: string; url_contains?: string }): string {
  const parts: string[] = [];
  if (typeof conditions.selector === "string") {
    parts.push(`!!document.querySelector(${JSON.stringify(conditions.selector)})`);
  }
  if (typeof conditions.text === "string") {
    parts.push(`(document.body ? (document.body.innerText || "") : "").includes(${JSON.stringify(conditions.text)})`);
  }
  if (typeof conditions.url_contains === "string") {
    parts.push(`location.href.includes(${JSON.stringify(conditions.url_contains)})`);
  }
  return `(${parts.length > 0 ? parts.join(" && ") : "false"})`;
}
