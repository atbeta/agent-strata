import type { SearchLocation } from "./search-target";
import type { ScrollOwner } from "./scroll-owner";

// The virtualizer can unmount any disclosure. Keep no strong references to
// rows, and never simulate a click or change the reader's saved preferences.
const openers = new WeakMap<HTMLElement, () => void>();

export function bindSearchReveal(el: HTMLElement, open: () => void) {
  openers.set(el, open);
}

function reveal(el: HTMLElement | null) {
  if (el) openers.get(el)?.();
  return el;
}

function listed(el: HTMLElement, attr: string, value: string): boolean {
  return (el.getAttribute(attr) ?? "").split(",").map((part) => part.trim()).includes(value);
}

function runForMessage(row: HTMLElement, index: number): HTMLElement | null {
  const needle = String(index);
  for (const el of row.querySelectorAll<HTMLElement>("[data-run-messages]")) {
    if (listed(el, "data-run-messages", needle)) return el;
  }
  return null;
}

function runForKey(row: HTMLElement, key: string): HTMLElement | null {
  for (const el of row.querySelectorAll<HTMLElement>("[data-run-keys]")) {
    if (listed(el, "data-run-keys", key)) return el;
  }
  return null;
}

function destination(row: HTMLElement, at: SearchLocation) {
  if (at.kind === "user") return row.querySelector<HTMLElement>('[data-message-role="user"]');
  if (at.kind === "assistant") {
    const selector = `[data-message-index="${at.index}"]`;
    let messages = Array.from(row.querySelectorAll<HTMLElement>(selector));
    if (messages.length === 0) {
      // A quiet message folded into an activity run has no message element
      // until the run opens. Solid usually flushes that synchronously; if it
      // does not, the caller's landing retry asks again on the next frame.
      reveal(runForMessage(row, at.index));
      messages = Array.from(row.querySelectorAll<HTMLElement>(selector));
    }
    const message = messages[0];
    if (!at.thought || !message) return message;
    const thoughtSelector = `[data-thought="${CSS.escape(at.thought)}"]`;
    for (const candidate of messages) {
      const thought = reveal(candidate.querySelector<HTMLElement>(thoughtSelector));
      if (thought) return thought.querySelector<HTMLElement>(".md") ?? thought;
    }
    return message;
  }
  const escaped = CSS.escape(at.run);
  const exact = row.querySelector<HTMLElement>(`[data-run-first="${escaped}"]`);
  const run = reveal(exact ?? runForKey(row, at.run));
  const call = reveal(run?.querySelector<HTMLElement>(`[data-call-id="${CSS.escape(at.call)}"]`) ?? null);
  if (!call || !at.output) return call;
  return call.querySelector<HTMLElement>("[data-shell-output]") ??
    call.querySelector<HTMLElement>("[data-tool-output]") ?? call;
}

// Markdown and syntax highlighting split a single word across text nodes.
// A range leaves the rendered tree (and Solid's ownership of it) intact.
export function matchingRange(root: HTMLElement, terms: string[]): Range | undefined {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  let text = "";
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    nodes.push(node as Text);
    text += node.nodeValue;
  }
  const lower = text.toLowerCase();
  for (const term of terms) {
    const pos = lower.indexOf(term);
    if (pos < 0) continue;
    const range = document.createRange();
    let offset = 0;
    for (const node of nodes) {
      const end = offset + node.length;
      if (offset <= pos && pos < end) range.setStart(node, pos - offset);
      if (pos + term.length <= end) {
        range.setEnd(node, pos + term.length - offset);
        return range;
      }
      offset = end;
    }
  }
}

function flash(element: HTMLElement, range?: Range) {
  const name = "strata-search-hit";
  const mark = range && typeof Highlight !== "undefined" && CSS.highlights ? new Highlight(range) : undefined;
  if (mark) CSS.highlights.set(name, mark);
  else element.setAttribute("data-search-focus", "");
  return () => {
    if (mark && CSS.highlights.get(name) === mark) CSS.highlights.delete(name);
    element.removeAttribute("data-search-focus");
  };
}

export function revealHit(
  scroller: HTMLElement,
  owner: Pick<ScrollOwner, "jumpTo" | "jumpToOffset">,
  at: SearchLocation,
  terms: string[],
  missing: () => void,
) {
  const selector = `[data-row-id="${CSS.escape(at.rowId)}"]`;
  let frame = 0;
  let clear: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let attempts = 0;
  let destinationAttempts = 0;
  const cancel = () => {
    cancelAnimationFrame(frame);
    clearTimeout(timer);
    clear?.();
    clear = undefined;
    scroller.removeEventListener("wheel", cancel);
    scroller.removeEventListener("pointerdown", cancel);
  };
  const land = () => {
    if (!scroller.isConnected) return cancel();
    const row = scroller.querySelector<HTMLElement>(selector);
    if (!row && ++attempts < 12) {
      frame = requestAnimationFrame(land);
      return;
    }
    if (!row) {
      if (++attempts < 12) {
        frame = requestAnimationFrame(land);
        return;
      }
      cancel();
      return missing();
    }
    const el = destination(row, at);
    if (!el) {
      // Opening a folded run is normally synchronous, but a framework batch
      // is allowed to make it one frame late. Retry briefly before giving up.
      if (++destinationAttempts < 12) {
        frame = requestAnimationFrame(land);
        return;
      }
      cancel();
      return missing();
    }
    const range = matchingRange(el, terms);
    const code = range?.startContainer.parentElement?.closest("pre");
    if (range && code) {
      const point = range.getBoundingClientRect();
      const box = code.getBoundingClientRect();
      code.scrollTop += point.top - box.top - code.clientHeight / 2;
      code.scrollLeft += point.left - box.left - code.clientWidth / 2;
    }
    const point = range?.getClientRects()[0] ?? el.getBoundingClientRect();
    const offset = point.top - row.getBoundingClientRect().top - scroller.clientHeight * 0.4;
    owner.jumpToOffset(at.rowId, offset);
    // Moving an existing row in the virtual window can collapse a live
    // Range. Bind after the window has committed, without moving it again.
    frame = requestAnimationFrame(() => {
      if (!el.isConnected) return cancel();
      const match = range?.collapsed ? matchingRange(el, terms) : range;
      clear = flash(el, match);
      timer = setTimeout(cancel, 2400);
    });
  };
  // First mount just the relevant segment. Its measured position inside the
  // row then belongs to the same scroll owner as outline and replay jumps.
  if (!scroller.querySelector(selector)) owner.jumpTo(at.rowId, "start");
  scroller.addEventListener("wheel", cancel, { passive: true });
  scroller.addEventListener("pointerdown", cancel);
  frame = requestAnimationFrame(land);
  return cancel;
}
