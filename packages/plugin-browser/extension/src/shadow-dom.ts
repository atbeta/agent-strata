// Helpers every page expression shares for reaching into open shadow roots.
//
// `querySelector`, `closest`, `contains` and `innerText` all stop at a shadow
// boundary, so a page built from web components looks empty to them. Closed
// roots stay out of reach: no page script can open them.
//
// A page without shadow roots must cost what it always did, so each helper
// takes the native path while `noShadow` is true.
export const SHADOW_DOM_SOURCE = String.raw`
  const shadowOf = (el) => (el.shadowRoot instanceof ShadowRoot ? el.shadowRoot : null);
  // Every open shadow root under a node, outer ones first.
  const openRoots = (from) => {
    const roots = [];
    const visit = (node) => {
      for (const el of node.querySelectorAll("*")) {
        const root = shadowOf(el);
        if (!root) continue;
        roots.push(root);
        visit(root);
      }
    };
    const own = shadowOf(from);
    if (own) {
      roots.push(own);
      visit(own);
    }
    visit(from);
    return roots;
  };
  let noShadow = openRoots(document).length === 0;
  // The parent in the tree the reader sees: a slotted element sits in its
  // slot, and the top of a shadow root sits in its host.
  const parentOf = (node) => {
    if (noShadow) return node.parentElement;
    const parent = node.parentNode;
    return node.assignedSlot || node.parentElement || (parent instanceof ShadowRoot ? parent.host : null);
  };
  const inside = (outer, node) => {
    if (outer.contains(node)) return true;
    if (noShadow) return false;
    for (let n = node; n; n = parentOf(n)) if (n === outer) return true;
    return false;
  };
  const closestOf = (el, css) => {
    if (noShadow) return el.closest(css);
    for (let n = el; n; n = parentOf(n)) if (n.matches && n.matches(css)) return n;
    return null;
  };
  // Matches in reading order, the inside of a component at its host's place.
  const deepAll = (from, css) => {
    if (noShadow) return from.querySelectorAll(css);
    const out = [];
    const visit = (node) => {
      for (const el of node.querySelectorAll("*")) {
        if (el.matches(css)) out.push(el);
        const root = shadowOf(el);
        if (root) visit(root);
      }
    };
    const own = shadowOf(from);
    if (own) visit(own);
    visit(from);
    return out;
  };
  // What a CSS selector names. The document's own matches win, so a selector
  // that was unique stays unique; only a selector that finds nothing there
  // looks inside components. "host >>> inner" steps into a named host.
  const matchAll = (css) => {
    let found;
    try {
      found = Array.from(document.querySelectorAll(css));
    } catch (error) {
      if (!css.includes(">>>")) throw error;
      const steps = css.split(">>>").map((step) => step.trim());
      found = matchAll(steps[0]);
      for (const step of steps.slice(1)) {
        const next = new Set();
        for (const host of found) {
          const root = shadowOf(host);
          if (!root) continue;
          const direct = root.querySelectorAll(step);
          for (const el of direct) next.add(el);
          if (direct.length === 0) for (const deeper of openRoots(root)) for (const el of deeper.querySelectorAll(step)) next.add(el);
        }
        found = Array.from(next);
      }
      return found;
    }
    if (found.length === 0 && !noShadow) {
      for (const root of openRoots(document)) found.push(...root.querySelectorAll(css));
    }
    return found;
  };
  // innerText for what is on screen, components included. Subtrees without a
  // host or a slot still use the browser's own innerText.
  const visibleText = (start) => {
    const native = (el) => (el.innerText !== undefined ? el.innerText : el.textContent) || "";
    if (noShadow) return native(start);
    const kidsOf = (el) => {
      const root = shadowOf(el);
      if (root) return root.childNodes;
      if (el instanceof HTMLSlotElement) {
        const assigned = el.assignedNodes();
        if (assigned.length > 0) return assigned;
      }
      return el.childNodes;
    };
    const mixed = new Set();
    const mark = (el) => {
      let hit = !!shadowOf(el) || el instanceof HTMLSlotElement;
      for (const kid of kidsOf(el)) if (kid.nodeType === 1 && mark(kid)) hit = true;
      if (hit) mixed.add(el);
      return hit;
    };
    if (!mark(start)) return native(start);
    // Finished lines, the line being built, and the breaks owed before it.
    const lines = [];
    let line = "";
    let breaks = 0;
    const preformatted = (style) => /^(pre|break-spaces)/.test(style.whiteSpace);
    const add = (text, asIs) => {
      const fresh = line === "" || " \n\t".includes(line[line.length - 1]);
      line += fresh && !asIs ? text.replace(/^ +/, "") : text;
    };
    const endLine = (count) => {
      line = line.replace(/ +$/, "");
      if (line !== "") {
        if (lines.length > 0) lines.push("\n".repeat(breaks));
        lines.push(line);
        line = "";
        breaks = 0;
      }
      breaks = Math.max(breaks, count);
    };
    const render = (node, style) => {
      if (node.nodeType === 3) {
        if (style.visibility !== "visible") return;
        const asIs = preformatted(style);
        add(asIs ? node.data : node.data.replace(/\s+/g, " "), asIs);
        return;
      }
      if (node.nodeType !== 1) return;
      const own = getComputedStyle(node);
      if (own.display === "none") return;
      // Also covers what a closed <details> or content-visibility keeps back.
      if (own.display !== "contents" && node.checkVisibility && !node.checkVisibility()) return;
      if (node.tagName === "BR") {
        endLine(0);
        breaks += 1;
        return;
      }
      const block = !/^(inline|contents|ruby|table-cell|none)/.test(own.display);
      const gap = node.tagName === "P" ? 2 : 1;
      if (block) endLine(gap);
      if (mixed.has(node)) for (const kid of kidsOf(node)) render(kid, own);
      else add(native(node), preformatted(own));
      if (own.display === "table-cell" && node.nextElementSibling) line += "\t";
      if (block) endLine(gap);
    };
    render(start, getComputedStyle(start));
    endLine(0);
    return lines.join("").trim();
  };
  const textOf = (el) => visibleText(el) || el.textContent || "";
`;