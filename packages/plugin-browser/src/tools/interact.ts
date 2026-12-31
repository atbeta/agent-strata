import type { ToolCallResult } from "@agent-strata/plugin-sdk";
import {
  BATCH_REQUEST_TIMEOUT_MS,
  BrowserError,
  dialogIn,
  dialogLineFor,
  editingCommandForChord,
  intIn,
  modifiersIn,
  pauseNoteFor,
  positionIn,
  resolveUploadPaths,
  throttlingNoteFor,
} from "../bridge-types";
import { isObject, textIn } from "../protocol";
import type { BridgeToolHost } from "./types";

export async function setFilesTool(
  host: BridgeToolHost,
  input: Record<string, unknown>,
  sessionId: string,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  const grant = host.resolveTargets(sessionId, input.page)[0]!;
  host.requireActive(grant);
  host.requireExtensionFor(grant, [1, 4], "browser_set_files");
  const frame = host.frameIn(input, grant);
  const target = host.targetIn(input, true, grant);
  const files = resolveUploadPaths(input.paths);
  const checkAccept = input.check_accept !== false;
  const result = await host.sendToGrant<{
    frame?: string;
    files?: { name?: string; size?: number; type?: string }[];
  }>(
    grant,
    "page.set_files",
    { ...frame, ...target.params, files, check_accept: checkAccept },
    signal,
  );
  host.touch(grant);
  const frameTag = typeof result?.frame === "string" && result.frame !== "f0" ? ` (frame ${result.frame})` : "";
  const attached = Array.isArray(result?.files) ? result.files : [];
  if (files.length === 0) {
    return { output: `Page ${grant.id}${frameTag}: cleared files on ${target.label}.` + pauseNoteFor(grant) };
  }
  const list = attached
    .map((f) => {
      const name = textIn(f.name, "?", 200);
      const size = typeof f.size === "number" ? ` (${f.size} bytes)` : "";
      return `${name}${size}`;
    })
    .join(", ");
  return {
    output:
      `Page ${grant.id}${frameTag}: attached ${attached.length || files.length} file(s) to ${target.label}${list ? `: ${list}` : ""}.` +
      pauseNoteFor(grant),
  };
}

export async function dropFilesTool(
  host: BridgeToolHost,
  input: Record<string, unknown>,
  sessionId: string,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  const grant = host.resolveTargets(sessionId, input.page)[0]!;
  host.requireActive(grant);
  host.requireExtensionFor(grant, [1, 4], "browser_drop_files");
  const frame = host.frameIn(input, grant);
  const target = host.targetIn(input, true, grant, true);
  const files = resolveUploadPaths(input.paths);
  if (files.length === 0) throw new BrowserError("paths must include at least one local file.", "bad_files", 400);
  const result = await host.sendToGrant<{ frame?: string }>(
    grant,
    "page.drop_files",
    { ...frame, ...target.params, files },
    signal,
  );
  host.touch(grant);
  const frameTag = typeof result?.frame === "string" && result.frame !== "f0" ? ` (frame ${result.frame})` : "";
  const names = files.map((p) => p.split(/[/\\]/).pop() ?? p).join(", ");
  return {
    output: `Page ${grant.id}${frameTag}: dropped ${files.length} file(s) onto ${target.label}: ${names}.` + pauseNoteFor(grant),
  };
}

export async function fillFieldsTool(
  host: BridgeToolHost,
  input: Record<string, unknown>,
  sessionId: string,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  const grant = host.resolveTargets(sessionId, input.page)[0]!;
  host.requireActive(grant);
  host.requireExtensionFor(grant, [1, 5], "batch fill_element fields");
  const defaultFrame = host.frameIn(input, grant);
  if (!Array.isArray(input.fields) || input.fields.length === 0) {
    throw new BrowserError("fields must be a non-empty array of form field updates.", "bad_form", 400);
  }
  if (input.fields.length > 50) throw new BrowserError("at most 50 fields can be filled in one call.", "bad_form", 400);
  const timeoutMs = input.timeout_ms !== undefined ? intIn(input.timeout_ms, 5000, 0, 30_000) : undefined;
  const fields: Record<string, unknown>[] = [];
  let keysWaitTotal = 0;
  for (let i = 0; i < input.fields.length; i++) {
    const raw = input.fields[i];
    if (!isObject(raw)) throw new BrowserError(`field #${i + 1} must be an object`, "bad_form", 400);
    const fieldFrame = raw.frame !== undefined ? host.frameIn(raw, grant) : defaultFrame;
    const target = host.targetIn(raw, true, grant, false);
    if (raw.mode !== undefined && raw.mode !== "text" && raw.mode !== "paste" && raw.mode !== "keys") {
      throw new BrowserError(`field #${i + 1}: mode must be "text", "paste" or "keys"`, "bad_mode", 400);
    }
    if (raw.html !== undefined && typeof raw.html !== "boolean") {
      throw new BrowserError(`field #${i + 1}: html must be a boolean`, "bad_mode", 400);
    }
    const modeFromHtml = raw.html === true ? "paste" : "text";
    if (raw.mode !== undefined && raw.html !== undefined && raw.mode !== modeFromHtml) {
      throw new BrowserError(
        `field #${i + 1}: mode ${JSON.stringify(raw.mode)} conflicts with html: ${String(raw.html)}`,
        "bad_mode",
        400,
      );
    }
    const mode = raw.mode !== undefined ? raw.mode : raw.html === true ? "paste" : "text";

    if (raw.paths !== undefined) {
      if (mode !== "text") throw new BrowserError(`field #${i + 1}: paths cannot be combined with mode ${mode}`, "bad_mode", 400);
      if (raw.value !== undefined) throw new BrowserError(`field #${i + 1}: give paths or value, not both`, "bad_form", 400);
      const files = resolveUploadPaths(raw.paths);
      fields.push({
        ...fieldFrame,
        ...target.params,
        mode: "files",
        kind: "file",
        files,
        check_accept: raw.check_accept !== false,
        label: target.label,
      });
      continue;
    }

    if (raw.delay_ms !== undefined && mode !== "keys") {
      throw new BrowserError(`field #${i + 1}: delay_ms is only valid with mode "keys"`, "bad_mode", 400);
    }
    if (raw.wait_ms !== undefined && mode !== "paste") {
      throw new BrowserError(`field #${i + 1}: wait_ms is only valid with mode "paste"`, "bad_mode", 400);
    }

    if (mode === "keys") {
      if (typeof raw.value !== "string") throw new BrowserError(`field #${i + 1}: mode "keys" needs a string value`, "bad_form", 400);
      if (raw.value.length === 0) throw new BrowserError(`field #${i + 1}: mode "keys" needs a non-empty value`, "bad_form", 400);
      if (raw.value.length > 1000) throw new BrowserError(`field #${i + 1}: keys value is too long (max 1000 characters)`, "bad_text", 400);
      if (raw.value.includes("\t")) {
        throw new BrowserError(
          `field #${i + 1}: a tab in mode "keys" would press Tab and move to the next field; remove it or use mode "text"`,
          "bad_text",
          400,
        );
      }
      if (
        raw.delay_ms !== undefined &&
        (typeof raw.delay_ms !== "number" || !Number.isInteger(raw.delay_ms) || raw.delay_ms < 0 || raw.delay_ms > 500)
      ) {
        throw new BrowserError(`field #${i + 1}: delay_ms must be an integer from 0 to 500`, "bad_delay", 400);
      }
      const delayMs = raw.delay_ms === undefined ? 0 : raw.delay_ms;
      keysWaitTotal += Array.from(raw.value).length * delayMs;
      if (keysWaitTotal > 20_000) throw new BrowserError("keys mode delays would exceed 20000 ms in one call", "too_long", 400);
      fields.push({
        ...fieldFrame,
        ...target.params,
        mode: "keys",
        kind: "keys",
        text: raw.value,
        delay_ms: delayMs,
        label: target.label,
      });
      continue;
    }

    if (mode === "paste") {
      if (typeof raw.value !== "string") throw new BrowserError(`field #${i + 1}: mode "paste" needs a string HTML value`, "bad_form", 400);
      if (raw.value.length > 200_000) throw new BrowserError(`field #${i + 1} value is too long (max 200000 characters)`, "bad_text", 400);
      if (
        raw.wait_ms !== undefined &&
        (typeof raw.wait_ms !== "number" || !Number.isInteger(raw.wait_ms) || raw.wait_ms < 0 || raw.wait_ms > 5000)
      ) {
        throw new BrowserError(`field #${i + 1}: wait_ms must be an integer from 0 to 5000`, "bad_wait", 400);
      }
      fields.push({
        ...fieldFrame,
        ...target.params,
        mode: "paste",
        kind: "paste",
        text: raw.value,
        ...(raw.wait_ms !== undefined ? { wait_ms: raw.wait_ms } : {}),
        label: target.label,
      });
      continue;
    }

    if (typeof raw.value === "boolean") {
      fields.push({
        ...fieldFrame,
        ...target.params,
        mode: "text",
        kind: "checked",
        checked: raw.value,
        label: target.label,
      });
    } else if (typeof raw.value === "string") {
      if (raw.value.length > 100_000) throw new BrowserError(`field #${i + 1} value is too long`, "bad_text", 400);
      fields.push({
        ...fieldFrame,
        ...target.params,
        mode: "text",
        kind: "text",
        text: raw.value,
        label: target.label,
      });
    } else {
      throw new BrowserError(`field #${i + 1} needs value (string or boolean) or paths (string[])`, "bad_form", 400);
    }
  }
  const result = await host.sendToGrant<{ results?: unknown }>(
    grant,
    "page.fill_form",
    { fields, ...(timeoutMs !== undefined ? { timeout_ms: timeoutMs } : {}) },
    signal,
    Math.max(host.timeoutMs, BATCH_REQUEST_TIMEOUT_MS),
  );
  host.touch(grant);
  const rawResults = Array.isArray(result?.results) ? result.results.filter(isObject) : [];
  const results = rawResults.map((entry, index) => {
    const selector = textIn(entry.label, `field #${index + 1}`, 300);
    const mode = textIn(entry.mode, "text", 20);
    const item: Record<string, unknown> = { selector, ok: entry.ok === true, mode };
    if (typeof entry.paragraphs === "number") item.paragraphs = entry.paragraphs;
    if (typeof entry.lists === "number" && entry.lists > 0) item.lists = entry.lists;
    if (typeof entry.listItems === "number" && entry.listItems > 0) item.listItems = entry.listItems;
    if (entry.ok !== true) item.error = textIn(entry.error, "unknown field error", 600);
    return item;
  });
  const okCount = results.filter((item) => item.ok === true).length;
  const total = fields.length;
  const header = `Page ${grant.id}: filled ${okCount}/${total} field${total === 1 ? "" : "s"}:`;
  const lines = results.map((item) => `- ${JSON.stringify(item)}`);
  return {
    output: [header, ...lines].join("\n") + pauseNoteFor(grant),
    ...(okCount === total ? {} : { isError: true }),
  };
}

export async function clickTool(
  host: BridgeToolHost,
  input: Record<string, unknown>,
  sessionId: string,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  const grant = host.resolveTargets(sessionId, input.page)[0]!;
  host.requireActive(grant);
  const frame = host.frameIn(input, grant);
  const position = positionIn(input.position);
  const force = input.force === true;
  if (force || position) host.requireExtensionFor(grant, [1, 4], "force/position click");
  const target = host.targetIn(input, !position, grant, true);
  if (input.button !== undefined && input.button !== "left" && input.button !== "right" && input.button !== "middle") {
    throw new BrowserError('button must be "left", "right" or "middle"', "bad_button", 400);
  }
  const button = input.button ?? "left";
  if (
    input.click_count !== undefined &&
    (typeof input.click_count !== "number" || !Number.isInteger(input.click_count) || input.click_count < 1 || input.click_count > 3)
  ) {
    throw new BrowserError("click_count must be 1, 2 or 3", "bad_click_count", 400);
  }
  const clickCount = input.click_count ?? 1;
  if (input.button !== undefined || input.click_count !== undefined || input.modifiers !== undefined || input.dialog !== undefined) {
    host.requireExtensionFor(grant, [1, 2], "click options and dialog handling");
  }
  const modifiers = modifiersIn(input.modifiers);
  const dialog = dialogIn(input);
  const result = await host.sendToGrant<Record<string, unknown>>(
    grant,
    "page.click",
    {
      ...frame,
      ...target.params,
      ...(force ? { force: true } : {}),
      ...(position ? { position } : {}),
      button,
      click_count: clickCount,
      modifiers,
      ...dialog,
    },
    signal,
  );
  host.touch(grant);
  const where = target.label || (position ? `(${Math.round(position.x)}, ${Math.round(position.y)})` : "target");
  const detail = [
    button === "left" ? "" : button,
    clickCount > 1 ? `${clickCount} clicks` : "",
    modifiers.length > 0 ? `with ${modifiers.join("+")}` : "",
    force ? "forced" : "",
  ].filter(Boolean).join(", ");
  return {
    output:
      `Page ${grant.id}: clicked ${where}${detail ? ` (${detail})` : ""}.${dialogLineFor(result)}` +
      throttlingNoteFor(result) +
      pauseNoteFor(grant),
  };
}

export async function hoverTool(
  host: BridgeToolHost,
  input: Record<string, unknown>,
  sessionId: string,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  const grant = host.resolveTargets(sessionId, input.page)[0]!;
  host.requireActive(grant);
  host.requireExtensionFor(grant, [1, 2], "browser_hover_element");
  const frame = host.frameIn(input, grant);
  const force = input.force === true;
  if (force) host.requireExtensionFor(grant, [1, 4], "force hover");
  const target = host.targetIn(input, true, grant, true);
  const dwell = intIn(input.dwell_ms, 100, 0, 5000);
  await host.sendToGrant(grant, "page.hover", { ...frame, ...target.params, ...(force ? { force: true } : {}), dwell_ms: dwell }, signal);
  host.touch(grant);
  return { output: `Page ${grant.id}: hovered over ${target.label}.` + pauseNoteFor(grant) };
}

export async function dragTool(
  host: BridgeToolHost,
  input: Record<string, unknown>,
  sessionId: string,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  const grant = host.resolveTargets(sessionId, input.page)[0]!;
  host.requireActive(grant);
  host.requireExtensionFor(grant, [1, 2], "browser_drag_element");
  const frame = host.frameIn(input, grant);
  const from = host.targetIn(input, true, grant);
  if (input.to_ref !== undefined && input.to_selector !== undefined) {
    throw new BrowserError("Give to_ref or to_selector, not both.", "bad_target", 400);
  }
  let to: { params: Record<string, unknown>; label: string };
  if (input.to_ref !== undefined) {
    const value = host.refIn(input.to_ref, grant);
    to = { params: { to_ref: value }, label: value };
  } else if (typeof input.to_selector === "string" && input.to_selector.trim()) {
    if (input.to_selector.length > 1000) throw new BrowserError("to_selector is too long", "bad_target", 400);
    to = { params: { to_selector: input.to_selector }, label: input.to_selector };
  } else {
    throw new BrowserError("Give to_ref or to_selector for the drop target.", "bad_target", 400);
  }
  const steps = intIn(input.steps, 12, 2, 60);
  const hold = intIn(input.hold_ms, 100, 0, 1000);
  const result = await host.sendToGrant<{ drops?: unknown }>(
    grant,
    "page.drag",
    { ...frame, ...from.params, ...to.params, steps, hold_ms: hold },
    signal,
  );
  host.touch(grant);
  const dropNote =
    typeof result?.drops !== "number"
      ? ""
      : result.drops > 0
        ? " (drop event fired)"
        : " (mouse released, but no DOM drop event fired — normal for pointer-based drag; for HTML5 drag the target must preventDefault() on dragover. Verify state with expect or browser_assert)";
  return { output: `Page ${grant.id}: dragged ${from.label} to ${to.label}${dropNote}.` + pauseNoteFor(grant) };
}

export async function insertHtmlTool(
  host: BridgeToolHost,
  input: Record<string, unknown>,
  sessionId: string,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  const grant = host.resolveTargets(sessionId, input.page)[0]!;
  host.requireActive(grant);
  host.requireExtensionFor(grant, [1, 5], "rich HTML insertion");
  const frame = host.frameIn(input, grant);
  const target = host.targetIn(input, true, grant);
  if (typeof input.html !== "string") {
    throw new BrowserError(
      'html must be a string (shape: { ref|selector, html: "<p>...</p>", replace?: boolean, at?: "caret"|"end"|"new-block" }).',
      "bad_html",
      400,
    );
  }
  if (input.html.length > 200_000) throw new BrowserError("html is too long (max 200000 characters).", "bad_html", 400);
  if (input.replace !== undefined && typeof input.replace !== "boolean") {
    throw new BrowserError("replace must be a boolean.", "bad_replace", 400);
  }
  if (input.at !== undefined && input.at !== "caret" && input.at !== "end" && input.at !== "new-block") {
    throw new BrowserError('at must be "caret", "end", or "new-block".', "bad_at", 400);
  }
  if (
    input.wait_ms !== undefined &&
    (typeof input.wait_ms !== "number" || !Number.isInteger(input.wait_ms) || input.wait_ms < 0 || input.wait_ms > 5000)
  ) {
    throw new BrowserError("wait_ms must be an integer from 0 to 5000.", "bad_wait", 400);
  }
  const replace = input.replace !== false;
  const at = input.at === "end" || input.at === "new-block" ? input.at : "caret";
  if (at !== "caret" && replace) {
    throw new BrowserError(`at:"${at}" is only valid with replace:false.`, "bad_at", 400);
  }
  if (at === "new-block") host.requireExtensionFor(grant, [1, 6, 1], 'insert_html at:"new-block"');
  else if (input.at !== undefined) host.requireExtensionFor(grant, [1, 5, 1], "insert_html at placement");
  const waitMs = input.wait_ms === undefined ? 1500 : input.wait_ms;
  const result = await host.sendToGrant<{
    paragraphs?: unknown;
    listItems?: unknown;
    lists?: unknown;
    html?: unknown;
    htmlChars?: unknown;
    handled?: unknown;
    changed?: unknown;
  }>(
    grant,
    "page.insert_html",
    { ...frame, ...target.params, html: input.html, replace, wait_ms: waitMs, ...(at !== "caret" ? { at } : {}) },
    signal,
  );
  host.touch(grant);
  const paragraphs = typeof result?.paragraphs === "number" ? result.paragraphs : 0;
  const listItems = typeof result?.listItems === "number" ? result.listItems : 0;
  const lists = typeof result?.lists === "number" ? result.lists : 0;
  const html = typeof result?.html === "string" ? result.html : "";
  const chars = typeof result?.htmlChars === "number" ? result.htmlChars : html.length;
  const listsNote =
    lists > 0
      ? `, ${lists} list${lists === 1 ? "" : "s"}${listItems > 0 ? ` (${listItems} item${listItems === 1 ? "" : "s"})` : ""}`
      : "";
  const head =
    `Page ${grant.id}: pasted HTML into ${target.label} (${chars} chars, ${paragraphs} paragraph block${paragraphs === 1 ? "" : "s"}${listsNote}).`;
  const max = 4000;
  const clipped = html.length > max;
  const body = html ? `\nHTML${clipped ? ` (first ${max} of ${html.length} chars)` : ""}: ${clipped ? html.slice(0, max) : html}` : "";
  return { output: head + body + pauseNoteFor(grant) };
}

export async function fillTool(
  host: BridgeToolHost,
  input: Record<string, unknown>,
  sessionId: string,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  const grant = host.resolveTargets(sessionId, input.page)[0]!;
  host.requireActive(grant);
  if (input.fields !== undefined) {
    if (input.text !== undefined || input.ref !== undefined || input.selector !== undefined) {
      throw new BrowserError(
        "Give fields for a batch, or ref/selector + text for one field, not both. Batch shape: { fields: [{ ref|selector, value|paths, mode? }] }.",
        "bad_form",
        400,
      );
    }
    if (input.dialog !== undefined) {
      throw new BrowserError("dialog is only supported for a single-field fill_element, not fields batches.", "bad_dialog", 400);
    }
    if (input.html !== undefined) {
      throw new BrowserError("Set html on each field when using fields, not at the top level.", "bad_html", 400);
    }
    return await fillFieldsTool(host, input, sessionId, signal);
  }
  if (input.html !== undefined && typeof input.html !== "boolean") {
    throw new BrowserError(
      'html must be a boolean on browser_fill_element (pass HTML in "text" with html: true, or call browser_insert_html({ ref|selector, html })).',
      "bad_html",
      400,
    );
  }
  if (input.html === true) {
    if (typeof input.text !== "string") {
      throw new BrowserError(
        'text must be a string when html is true (shape: { ref|selector, text: "<p>...</p>", html: true }, or call browser_insert_html({ ref|selector, html })).',
        "bad_text",
        400,
      );
    }
    if (input.dialog !== undefined) {
      throw new BrowserError("dialog is only supported for plain-text fill_element, not html:true.", "bad_dialog", 400);
    }
    return await insertHtmlTool(
      host,
      { page: input.page, frame: input.frame, ref: input.ref, selector: input.selector, html: input.text, replace: true },
      sessionId,
      signal,
    );
  }
  const frame = host.frameIn(input, grant);
  const target = host.targetIn(input, true, grant);
  if (typeof input.text !== "string") {
    throw new BrowserError(
      "text must be a string (single field: { ref|selector, text, html? }; batch: { fields: [{ ref|selector, value|paths, mode? }] }).",
      "bad_text",
      400,
    );
  }
  if (input.text.length > 100_000) throw new BrowserError("text is too long", "bad_text", 400);
  if (input.dialog !== undefined) host.requireExtensionFor(grant, [1, 2], "dialog handling");
  const dialog = dialogIn(input);
  const result = await host.sendToGrant<Record<string, unknown>>(
    grant,
    "page.fill",
    { ...frame, ...target.params, text: input.text, ...dialog },
    signal,
  );
  host.touch(grant);
  const contenteditable = result?.contenteditable === true;
  const paragraphs = typeof result?.paragraphs === "number" ? result.paragraphs : input.text.trim() ? 1 : 0;
  return {
    output:
      `Page ${grant.id}: filled ${target.label} (${input.text.length} characters).${dialogLineFor(result)}` +
      (contenteditable
        ? `\nNote: contenteditable was filled as plain text (${paragraphs} paragraph block${paragraphs === 1 ? "" : "s"}); newlines/lists are flattened. Use browser_insert_html to preserve paragraphs/lists.`
        : "") +
      pauseNoteFor(grant),
  };
}

export async function pressTool(
  host: BridgeToolHost,
  input: Record<string, unknown>,
  sessionId: string,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  const grant = host.resolveTargets(sessionId, input.page)[0]!;
  host.requireActive(grant);
  if (input.text !== undefined) {
    if (typeof input.text !== "string" || input.text.length === 0) {
      throw new BrowserError("text must be a non-empty string.", "bad_text", 400);
    }
    if (input.key !== undefined) throw new BrowserError("Give key or text, not both.", "bad_key", 400);
    if (input.text.length > 1000) throw new BrowserError("text is too long (max 1000 characters).", "bad_text", 400);
    if (
      input.delay_ms !== undefined &&
      (typeof input.delay_ms !== "number" || !Number.isInteger(input.delay_ms) || input.delay_ms < 0 || input.delay_ms > 500)
    ) {
      throw new BrowserError("delay_ms must be an integer from 0 to 500.", "bad_delay", 400);
    }
    const chars = Array.from(input.text).length;
    const delayMs = input.delay_ms === undefined ? 0 : input.delay_ms;
    if (chars * delayMs > 20_000) {
      throw new BrowserError("text and delay_ms would take too long (max 20000 ms of waits); shorten the text or delay.", "too_long", 400);
    }
    if (input.dialog !== undefined) host.requireExtensionFor(grant, [1, 2], "dialog handling");
    host.requireExtensionFor(grant, [1, 5], "text typing");
    const frame = host.frameIn(input, grant);
    const dialog = dialogIn(input);
    const params: Record<string, unknown> = {
      ...frame,
      text: input.text,
      delay_ms: delayMs,
      ...host.targetIn(input, false, grant).params,
      ...dialog,
    };
    const result = await host.sendToGrant<Record<string, unknown>>(grant, "page.press", params, signal);
    host.touch(grant);
    const typed = typeof result?.typed === "number" ? result.typed : chars;
    const preview = input.text.length > 40 ? `${input.text.slice(0, 40)}…` : input.text;
    return {
      output:
        `Page ${grant.id}: typed ${typed} character${typed === 1 ? "" : "s"} ${JSON.stringify(preview)}` +
        (delayMs > 0 ? ` (${delayMs} ms between keys)` : "") +
        `.${dialogLineFor(result)}` +
        pauseNoteFor(grant),
    };
  }
  if (typeof input.key !== "string" || input.key.length === 0 || input.key.length > 40) {
    throw new BrowserError("key is required (for example Enter, Tab, or ctrl+a)", "bad_key", 400);
  }
  if (input.delay_ms !== undefined) throw new BrowserError("delay_ms is only valid with text.", "bad_delay", 400);
  if (input.dialog !== undefined) host.requireExtensionFor(grant, [1, 2], "dialog handling");
  const command = editingCommandForChord(input.key);
  if (command) host.requireExtensionFor(grant, [1, 6, 2], "editing key commands");
  const frame = host.frameIn(input, grant);
  const dialog = dialogIn(input);
  const params: Record<string, unknown> = {
    ...frame,
    key: input.key,
    ...(command ? { command } : {}),
    ...host.targetIn(input, false, grant).params,
    ...dialog,
  };
  const result = await host.sendToGrant<Record<string, unknown>>(grant, "page.press", params, signal);
  host.touch(grant);
  return { output: `Page ${grant.id}: pressed ${input.key}.${dialogLineFor(result)}` + pauseNoteFor(grant) };
}

export async function scrollTool(
  host: BridgeToolHost,
  input: Record<string, unknown>,
  sessionId: string,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  const grant = host.resolveTargets(sessionId, input.page)[0]!;
  host.requireActive(grant);
  const frame = host.frameIn(input, grant);
  const target = host.targetIn(input, false, grant);
  const dir = ["up", "down", "left", "right"].includes(String(input.direction)) ? String(input.direction) : "down";
  if (target.label || dir === "left" || dir === "right") {
    host.requireExtensionFor(grant, [1, 4], "container/horizontal scrolling");
  }
  const amount = intIn(input.amount, 600, 1, 3000);
  const result = await host.sendToGrant<{ scrollY?: number; scrollX?: number; scrollTop?: number; scrollLeft?: number }>(
    grant,
    "page.scroll",
    { ...frame, ...target.params, direction: dir, amount },
    signal,
  );
  host.touch(grant);
  const pos =
    typeof result?.scrollTop === "number"
      ? ` (scrollTop ${Math.round(result.scrollTop)}, scrollLeft ${Math.round(result.scrollLeft ?? 0)})`
      : typeof result?.scrollY === "number"
        ? ` (scrollY ${Math.round(result.scrollY)}${dir === "left" || dir === "right" ? `, scrollX ${Math.round(result.scrollX ?? 0)}` : ""})`
        : "";
  const scope = target.label ? ` inside ${target.label}` : "";
  return { output: `Page ${grant.id}: scrolled ${dir} ${amount}px${scope}${pos}.` + pauseNoteFor(grant) };
}

export async function pasteSecretTool(
  host: BridgeToolHost,
  input: Record<string, unknown>,
  sessionId: string,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  const grant = host.resolveTargets(sessionId, input.page)[0]!;
  host.requireActive(grant);
  host.requireExtensionFor(grant, [1, 6], "browser_paste_secret");
  const frame = host.frameIn(input, grant);
  const target = host.targetIn(input, true, grant);
  if (input.replace !== undefined && typeof input.replace !== "boolean") {
    throw new BrowserError("replace must be boolean.", "bad_replace", 400);
  }
  const result = await host.sendToGrant<{ handled?: boolean; fallback?: boolean }>(
    grant,
    "page.paste_secret",
    { ...frame, ...target.params, replace: input.replace !== false },
    signal,
  );
  host.touch(grant);
  return {
    output: `Page ${grant.id}: clipboard secret pasted into the requested field (${result?.handled ? "paste event" : "insertText fallback"}). The value and its length were not returned or recorded; the clipboard was left unchanged.`,
  };
}
