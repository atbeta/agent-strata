import { isObject } from "../../../../src/protocol";
import {
  DRAG_PROBE_EXPRESSION,
  boxExpression,
  containerScrollInfoExpression,
  currentDocExpression,
  fileInputProbeExpression,
  fillExpression,
  focusExpression,
  focusSelectExpression,
  insertHtmlExpression,
  pasteSecretExpression,
  resolveElementExpression,
  scrollInfoExpression,
  setCheckedExpression,
} from "../../page-scripts";
import { requireAttached } from "../connection";
import {
  applyFileInput,
  cleanForPaste,
  evaluateInFrame,
  frameViewportRect,
  matchesAccept,
  readClipboardSecret,
  readTabThrottleState,
  resolveContextId,
  resolveTargetFrame,
  targetFrom,
  untilReady,
  waitBudget,
} from "../frames";
import {
  armDialog,
  batchFieldCost,
  finishDialog,
  mouseModifiers,
  pressKey,
  typeText,
} from "../input-helpers";
import {
  BATCH_HARD_LIMIT_MS,
  BATCH_WAIT_LIMIT_MS,
  PageError,
  cdp,
  chromeError,
  sleep,
  sleepUnlessAborted,
  t,
  type DialogRecord,
  type Found,
  type ResolvedFrame,
} from "../state";

export const INTERACT_METHODS = new Set([
  "page.set_files",
  "page.drop_files",
  "page.fill_form",
  "page.click",
  "page.hover",
  "page.drag",
  "page.fill",
  "page.insert_html",
  "page.paste_secret",
  "page.press",
  "page.scroll",
]);

export async function handleInteractMethod(
  method: string,
  tabId: number,
  params: Record<string, unknown>,
  signal: AbortSignal,
): Promise<unknown> {
  switch (method) {
    case "page.set_files": {
      const runtime = await requireAttached(tabId);
      const target = targetFrom(params, true)!;
      const { frame } = await resolveTargetFrame(tabId, runtime, params.frame, params.ref);
      const files = Array.isArray(params.files)
        ? params.files.filter((p): p is string => typeof p === "string" && p.length > 0)
        : [];
      const checkAccept = params.check_accept !== false;
      const probe = await untilReady(
        tabId,
        runtime,
        frame,
        target,
        () => fileInputProbeExpression(target),
        waitBudget(params),
        signal,
      );
      const multiple = probe.multiple === true;
      const accept = typeof probe.accept === "string" ? probe.accept : "";
      if (files.length > 1 && !multiple) {
        throw new PageError("NOT_MULTIPLE", 'this <input type="file"> does not have the multiple attribute (pass 1 file)');
      }
      if (checkAccept && accept && files.length > 0) {
        const rejected = files.filter((p) => !matchesAccept(p, accept));
        if (rejected.length > 0) {
          const names = rejected.map((p) => p.split(/[/\\]/).pop() ?? p).join(", ");
          throw new PageError(
            "ACCEPT_MISMATCH",
            `file(s) ${names} do not match input accept="${accept}". Pass matching files or set check_accept: false.`,
          );
        }
      }
      const contextId = await resolveContextId(tabId, runtime, frame);
      const evalRes = await cdp(
        tabId,
        "Runtime.evaluate",
        {
          expression: resolveElementExpression(target),
          returnByValue: false,
          ...(contextId !== undefined ? { contextId } : {}),
        },
        frame.sessionId,
      );
      const objectId =
        isObject(evalRes.result) && typeof evalRes.result.objectId === "string" ? evalRes.result.objectId : undefined;
      if (!objectId) throw new PageError("BAD_TARGET", "could not resolve the file input element");
      try {
        const attached = await applyFileInput(tabId, frame, objectId, files);
        return { ok: true, frame: frame.alias, files: attached };
      } finally {
        await cdp(tabId, "Runtime.releaseObject", { objectId }, frame.sessionId).catch(() => {});
      }
    }
    case "page.drop_files": {
      const runtime = await requireAttached(tabId);
      const target = targetFrom(params, true, true)!;
      const { frame, all } = await resolveTargetFrame(tabId, runtime, params.frame, params.ref);
      const files = Array.isArray(params.files)
        ? params.files.filter((p): p is string => typeof p === "string" && p.length > 0)
        : [];
      if (files.length === 0) throw new PageError("BAD_REQUEST", "files is required");
      const box = await untilReady(
        tabId,
        runtime,
        frame,
        target,
        () => boxExpression(target, true, true),
        waitBudget(params),
        signal,
      );
      const offset = frame.alias === "f0" ? { x: 0, y: 0 } : await frameViewportRect(tabId, runtime, frame, all, true);
      const x = offset.x + (typeof box.x === "number" ? box.x : 0);
      const y = offset.y + (typeof box.y === "number" ? box.y : 0);
      const dragData = { items: [], files, dragOperationsMask: 1 };
      await cdp(tabId, "Input.dispatchDragEvent", { type: "dragEnter", x, y, data: dragData });
      await cdp(tabId, "Input.dispatchDragEvent", { type: "dragOver", x, y, data: dragData });
      await sleepUnlessAborted(40, signal);
      await cdp(tabId, "Input.dispatchDragEvent", { type: "drop", x, y, data: dragData });
      await sleep(40);
      return { ok: true, frame: frame.alias };
    }
    case "page.fill_form": {
      const runtime = await requireAttached(tabId);
      const fields = Array.isArray(params.fields) ? params.fields.filter(isObject) : [];
      if (fields.length === 0) throw new PageError("BAD_REQUEST", "fields is required");
      const fieldBudget = waitBudget(params);
      const started = Date.now();
      const results: Record<string, unknown>[] = [];
      let filled = 0;
      for (let i = 0; i < fields.length; i++) {
        if (signal.aborted) throw new PageError("ABORTED", "the action was interrupted");
        const field = fields[i]!;
        const label = typeof field.label === "string" ? field.label : `field #${i + 1}`;
        const mode =
          typeof field.mode === "string"
            ? field.mode
            : field.kind === "paste"
              ? "paste"
              : field.kind === "keys"
                ? "keys"
                : field.kind === "file"
                  ? "files"
                  : "text";
        let paragraphs: number | undefined;
        let lists: number | undefined;
        let listItems: number | undefined;
        let typed: number | undefined;
        try {
          const elapsed = Date.now() - started;
          if (elapsed + batchFieldCost(field) > BATCH_HARD_LIMIT_MS) {
            throw new PageError(
              "BATCH_TIMEOUT",
              `not attempted: the batch had already used ${Math.round(elapsed / 1000)} s; send this field in another call`,
            );
          }
          const budget = Math.min(fieldBudget, Math.max(0, BATCH_WAIT_LIMIT_MS - elapsed));
          const target = targetFrom(field, true)!;
          const { frame } = await resolveTargetFrame(tabId, runtime, field.frame, field.ref);
          if (field.kind === "file") {
            const files = Array.isArray(field.files)
              ? field.files.filter((p): p is string => typeof p === "string" && p.length > 0)
              : [];
            const probe = await untilReady(
              tabId,
              runtime,
              frame,
              target,
              () => fileInputProbeExpression(target),
              budget,
              signal,
            );
            const multiple = probe.multiple === true;
            const accept = typeof probe.accept === "string" ? probe.accept : "";
            if (files.length > 1 && !multiple) {
              throw new PageError("NOT_MULTIPLE", 'this <input type="file"> does not allow multiple files');
            }
            if (field.check_accept !== false && accept && files.length > 0) {
              const rejected = files.filter((p) => !matchesAccept(p, accept));
              if (rejected.length > 0) {
                throw new PageError("ACCEPT_MISMATCH", `file(s) do not match accept="${accept}"`);
              }
            }
            const contextId = await resolveContextId(tabId, runtime, frame);
            const evalRes = await cdp(
              tabId,
              "Runtime.evaluate",
              {
                expression: resolveElementExpression(target),
                returnByValue: false,
                ...(contextId !== undefined ? { contextId } : {}),
              },
              frame.sessionId,
            );
            const objectId =
              isObject(evalRes.result) && typeof evalRes.result.objectId === "string"
                ? evalRes.result.objectId
                : undefined;
            if (!objectId) throw new PageError("BAD_TARGET", "could not resolve the file input element");
            try {
              await applyFileInput(tabId, frame, objectId, files);
            } finally {
              await cdp(tabId, "Runtime.releaseObject", { objectId }, frame.sessionId).catch(() => {});
            }
          } else if (field.kind === "checked") {
            const want = field.checked === true;
            await untilReady(
              tabId,
              runtime,
              frame,
              target,
              () => setCheckedExpression(target, want),
              budget,
              signal,
            );
          } else if (field.kind === "paste") {
            const html = typeof field.text === "string" ? field.text : "";
            const waitMs = Math.min(5000, Math.max(0, typeof field.wait_ms === "number" ? Math.floor(field.wait_ms) : 1500));
            const content = await cleanForPaste(html, frame.url);
            const pasted = await untilReady(
              tabId,
              runtime,
              frame,
              target,
              () => insertHtmlExpression(target, content, true, waitMs),
              budget,
              signal,
            );
            if (pasted.handled !== true && pasted.fallback !== true) {
              throw new PageError(
                "PASTE_UNHANDLED",
                t(
                  "页面没有处理 paste 事件，insertHTML 回退也未生效；目标可能不是可接收粘贴的富文本编辑器。",
                  "The page did not handle the paste event and the insertHTML fallback did not apply; the target may not be an editor that accepts pasted HTML.",
                ),
              );
            }
            if (typeof pasted.paragraphs === "number") paragraphs = pasted.paragraphs;
            if (typeof pasted.lists === "number") lists = pasted.lists;
            if (typeof pasted.listItems === "number") listItems = pasted.listItems;
          } else if (field.kind === "keys") {
            const text = typeof field.text === "string" ? field.text : "";
            const delay = Math.min(500, Math.max(0, typeof field.delay_ms === "number" ? Math.floor(field.delay_ms) : 0));
            await untilReady(tabId, runtime, frame, target, () => focusSelectExpression(target, /[\r\n]/.test(text)), budget, signal);
            typed = await typeText(tabId, text, delay, signal);
          } else {
            const text = typeof field.text === "string" ? field.text : "";
            const filledResult = await untilReady(
              tabId,
              runtime,
              frame,
              target,
              () => fillExpression(target, text),
              budget,
              signal,
            );
            if (filledResult.contenteditable === true) {
              paragraphs = typeof filledResult.paragraphs === "number" ? filledResult.paragraphs : 1;
            }
          }
          const result: Record<string, unknown> = { label, ok: true, mode };
          if (paragraphs !== undefined) result.paragraphs = paragraphs;
          if (lists !== undefined && lists > 0) result.lists = lists;
          if (listItems !== undefined && listItems > 0) result.listItems = listItems;
          if (typed !== undefined) result.typed = typed;
          results.push(result);
          filled += 1;
        } catch (error) {
          const code = error instanceof PageError ? error.code : "FORM_ERROR";
          const msg = error instanceof PageError ? error.message : chromeError(error);
          if (code === "ABORTED" || code === "STOPPED") throw new PageError(code, msg);
          results.push({ label, ok: false, mode, error: msg, code });
        }
      }
      return { ok: true, filled, results };
    }
    case "page.click": {
      const runtime = await requireAttached(tabId);
      const force = params.force === true;
      const posObj =
        isObject(params.position) && typeof params.position.x === "number" && typeof params.position.y === "number"
          ? { x: params.position.x, y: params.position.y }
          : undefined;
      const target = targetFrom(params, !posObj, true);
      const { frame, all } = await resolveTargetFrame(tabId, runtime, params.frame, params.ref);
      const budget = waitBudget(params);
      let before = "";
      let localX = posObj?.x ?? 0;
      let localY = posObj?.y ?? 0;
      if (target) {
        let previous: Found | undefined;
        const settle =
          budget > 0 && !force
            ? async (found: Found) => {
                const same =
                  previous !== undefined &&
                  Math.abs(Number(found.x) - Number(previous.x)) < 1 &&
                  Math.abs(Number(found.y) - Number(previous.y)) < 1 &&
                  Math.abs(Number(found.w) - Number(previous.w)) < 1 &&
                  Math.abs(Number(found.h) - Number(previous.h)) < 1;
                previous = found;
                if (!same) await sleep(60);
                return same;
              }
            : undefined;
        const box = await untilReady(
          tabId,
          runtime,
          frame,
          target,
          () => boxExpression(target, true, force, posObj),
          budget,
          signal,
          settle,
        );
        before = typeof box.doc === "string" ? box.doc : "";
        localX = typeof box.x === "number" ? box.x : 0;
        localY = typeof box.y === "number" ? box.y : 0;
      } else {
        const cur = await evaluateInFrame(tabId, runtime, frame, currentDocExpression).catch(() => "");
        before = typeof cur === "string" ? cur : "";
      }
      const offset = frame.alias === "f0" ? { x: 0, y: 0 } : await frameViewportRect(tabId, runtime, frame, all, true);
      const x = offset.x + localX;
      const y = offset.y + localY;
      const button = params.button === "right" || params.button === "middle" ? params.button : "left";
      const clickCount = Math.min(3, Math.max(1, typeof params.click_count === "number" ? Math.floor(params.click_count) : 1));
      const buttonBits = button === "right" ? 2 : button === "middle" ? 4 : 1;
      const modifiers = mouseModifiers(params.modifiers);
      armDialog(runtime, params.dialog);
      let dialogResult: { dialog?: DialogRecord } = {};
      try {
        await cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none", buttons: 0, modifiers });
        for (let n = 1; n <= clickCount; n++) {
          await cdp(tabId, "Input.dispatchMouseEvent", {
            type: "mousePressed",
            x,
            y,
            button,
            buttons: buttonBits,
            clickCount: n,
            modifiers,
          });
          await cdp(tabId, "Input.dispatchMouseEvent", {
            type: "mouseReleased",
            x,
            y,
            button,
            buttons: 0,
            clickCount: n,
            modifiers,
          });
          if (n < clickCount) await sleep(40);
        }
        await sleep(30);
      } finally {
        dialogResult = finishDialog(runtime);
      }
      const after = await evaluateInFrame(tabId, runtime, frame, currentDocExpression).catch(() => "");
      if (typeof after === "string" && after !== before) {
        runtime.refDocs.delete(frame.frameId);
        if (frame.alias === "f0") runtime.refDoc = undefined;
      }
      const throttle = await readTabThrottleState(tabId);
      return {
        ok: true,
        docChanged: typeof after === "string" && after !== before,
        visibilityState: throttle.visibilityState,
        tabActive: throttle.active,
        ...(throttle.throttled ? { throttled: true } : {}),
        ...dialogResult,
      };
    }
    case "page.hover": {
      const runtime = await requireAttached(tabId);
      const force = params.force === true;
      const target = targetFrom(params, true, true)!;
      const { frame, all } = await resolveTargetFrame(tabId, runtime, params.frame, params.ref);
      const box = await untilReady(
        tabId,
        runtime,
        frame,
        target,
        () => boxExpression(target, true, force),
        waitBudget(params),
        signal,
      );
      const offset = frame.alias === "f0" ? { x: 0, y: 0 } : await frameViewportRect(tabId, runtime, frame, all, true);
      const x = offset.x + (typeof box.x === "number" ? box.x : 0);
      const y = offset.y + (typeof box.y === "number" ? box.y : 0);
      if (signal.aborted) throw new PageError("ABORTED", "the action was interrupted");
      await cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none", buttons: 0 });
      const dwell = Math.min(5000, Math.max(0, typeof params.dwell_ms === "number" ? Math.floor(params.dwell_ms) : 100));
      await sleepUnlessAborted(dwell, signal);
      return { ok: true, x, y };
    }
    case "page.drag": {
      const runtime = await requireAttached(tabId);
      const from = targetFrom(params, true)!;
      const to = targetFrom({ ref: params.to_ref, selector: params.to_selector }, true)!;
      const { frame: fromFrame, all } = await resolveTargetFrame(tabId, runtime, params.frame, params.ref);
      const { frame: toFrame } = await resolveTargetFrame(tabId, runtime, params.frame, params.to_ref);
      const budget = waitBudget(params);
      await untilReady(tabId, runtime, toFrame, to, () => boxExpression(to, true), budget, signal);
      const fromBox = await untilReady(tabId, runtime, fromFrame, from, () => boxExpression(from), budget, signal);
      const toBox = await untilReady(tabId, runtime, toFrame, to, () => boxExpression(to, false), budget, signal);
      const readProbe = async (frame: ResolvedFrame): Promise<{ drops: number }> => {
        const raw = await evaluateInFrame(tabId, runtime, frame, DRAG_PROBE_EXPRESSION).catch(() => undefined);
        return { drops: isObject(raw) ? Number(raw.drops) || 0 : 0 };
      };
      const beforeFromDrops = (await readProbe(fromFrame)).drops;
      const beforeToDrops = fromFrame.frameId === toFrame.frameId ? beforeFromDrops : (await readProbe(toFrame)).drops;
      const fromOffset =
        fromFrame.alias === "f0" ? { x: 0, y: 0 } : await frameViewportRect(tabId, runtime, fromFrame, all, true);
      const toOffset =
        toFrame.alias === "f0"
          ? { x: 0, y: 0 }
          : toFrame.frameId === fromFrame.frameId
            ? fromOffset
            : await frameViewportRect(tabId, runtime, toFrame, all, false);
      const x1 = fromOffset.x + (typeof fromBox.x === "number" ? fromBox.x : 0);
      const y1 = fromOffset.y + (typeof fromBox.y === "number" ? fromBox.y : 0);
      const x2 = toOffset.x + (typeof toBox.x === "number" ? toBox.x : 0);
      const y2 = toOffset.y + (typeof toBox.y === "number" ? toBox.y : 0);
      const steps = Math.min(60, Math.max(2, typeof params.steps === "number" ? Math.floor(params.steps) : 12));
      const hold = Math.min(1000, Math.max(0, typeof params.hold_ms === "number" ? Math.floor(params.hold_ms) : 100));
      let pressed = false;
      let atX = x1;
      let atY = y1;
      try {
        if (signal.aborted) throw new PageError("ABORTED", "the action was interrupted");
        await cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x: x1, y: y1, button: "none", buttons: 0 });
        await cdp(tabId, "Input.dispatchMouseEvent", {
          type: "mousePressed",
          x: x1,
          y: y1,
          button: "left",
          buttons: 1,
          clickCount: 1,
        });
        pressed = true;
        await sleepUnlessAborted(hold, signal);
        for (let i = 1; i <= steps; i++) {
          const frac = i / steps;
          atX = x1 + (x2 - x1) * frac;
          atY = y1 + (y2 - y1) * frac;
          await cdp(tabId, "Input.dispatchMouseEvent", {
            type: "mouseMoved",
            x: atX,
            y: atY,
            button: "left",
            buttons: 1,
          });
          await sleepUnlessAborted(10, signal);
        }
        await sleepUnlessAborted(30, signal);
        await cdp(tabId, "Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: x2,
          y: y2,
          button: "left",
          buttons: 0,
          clickCount: 1,
        });
        pressed = false;
      } finally {
        if (pressed) {
          await cdp(tabId, "Input.dispatchMouseEvent", {
            type: "mouseReleased",
            x: atX,
            y: atY,
            button: "left",
            buttons: 0,
            clickCount: 1,
          }).catch(() => {});
        }
      }
      await sleep(80);
      const after = await evaluateInFrame(tabId, runtime, fromFrame, currentDocExpression).catch(() => "");
      const docChanged = typeof after === "string" && after !== fromBox.doc;
      if (docChanged) {
        runtime.refDocs.delete(fromFrame.frameId);
        if (fromFrame.alias === "f0") runtime.refDoc = undefined;
      }
      const afterToDrops = (await readProbe(toFrame)).drops;
      return { ok: true, docChanged, drops: Math.max(0, afterToDrops - beforeToDrops) };
    }
    case "page.fill": {
      const runtime = await requireAttached(tabId);
      const target = targetFrom(params, true)!;
      const { frame } = await resolveTargetFrame(tabId, runtime, params.frame, params.ref);
      const text = typeof params.text === "string" ? params.text : "";
      const deadline = Date.now() + waitBudget(params);
      let dialogResult: { dialog?: DialogRecord } = {};
      let filled: Found | undefined;
      while (!filled) {
        await untilReady(tabId, runtime, frame, target, () => fillExpression(target, text, true), Math.max(0, deadline - Date.now()), signal);
        armDialog(runtime, params.dialog);
        try {
          filled = await untilReady(tabId, runtime, frame, target, () => fillExpression(target, text), 0, signal);
        } catch (error) {
          const again = error instanceof PageError && error.code === "NOT_READY" && !runtime.lastDialog && Date.now() < deadline;
          if (!again) throw error;
          await sleep(100);
        } finally {
          dialogResult = finishDialog(runtime);
        }
      }
      return {
        ok: true,
        ...(filled?.contenteditable === true
          ? { contenteditable: true, paragraphs: typeof filled.paragraphs === "number" ? filled.paragraphs : 1 }
          : {}),
        ...dialogResult,
      };
    }
    case "page.insert_html": {
      const runtime = await requireAttached(tabId);
      const target = targetFrom(params, true)!;
      const { frame } = await resolveTargetFrame(tabId, runtime, params.frame, params.ref);
      const html = params.html;
      if (typeof html !== "string") throw new PageError("BAD_REQUEST", t("html 必须是字符串。", "html must be a string."));
      if (html.length > 200_000) throw new PageError("BAD_REQUEST", t("html 太长（最多 200000 字符）。", "html is too long (max 200000 characters)."));
      const replace = params.replace !== false;
      const at = typeof params.at === "string" ? params.at : "caret";
      if (at !== "caret" && at !== "end" && at !== "new-block") {
        throw new PageError(
          "BAD_REQUEST",
          t('at 只能是 "caret"、"end" 或 "new-block"。', 'at must be "caret", "end", or "new-block".'),
        );
      }
      if (at !== "caret" && replace) {
        throw new PageError(
          "BAD_REQUEST",
          t(`at:"${at}" 只能和 replace:false 一起用。`, `at:"${at}" is only valid with replace:false.`),
        );
      }
      const waitMs = Math.min(5000, Math.max(0, typeof params.wait_ms === "number" ? Math.floor(params.wait_ms) : 1500));
      const content = await cleanForPaste(html, frame.url);
      const result = await untilReady(
        tabId,
        runtime,
        frame,
        target,
        () => insertHtmlExpression(target, content, replace, waitMs, at),
        waitBudget(params),
        signal,
      );
      if (result.handled !== true && result.fallback !== true) {
        throw new PageError(
          "PASTE_UNHANDLED",
          t(
            "页面没有处理 paste 事件，insertHTML 回退也未生效；目标可能不是可接收粘贴的富文本编辑器。",
            "The page did not handle the paste event and the insertHTML fallback did not apply; the target may not be an editor that accepts pasted HTML.",
          ),
        );
      }
      return { ...result, ok: true };
    }
    case "page.paste_secret": {
      const runtime = await requireAttached(tabId);
      const target = targetFrom(params, true)!;
      const { frame } = await resolveTargetFrame(tabId, runtime, params.frame, params.ref);
      const secret = await readClipboardSecret();
      const result = await untilReady(
        tabId,
        runtime,
        frame,
        target,
        () => pasteSecretExpression(target, secret, params.replace !== false),
        waitBudget(params),
        signal,
      );
      if (result.handled !== true && result.fallback !== true) {
        throw new PageError("PASTE_UNHANDLED", "The field did not handle paste and the insertText fallback did not apply.");
      }
      return { ok: true, frame: frame.alias, handled: result.handled === true, fallback: result.fallback === true };
    }
    case "page.press": {
      const runtime = await requireAttached(tabId);
      const key = typeof params.key === "string" ? params.key : "";
      const text = typeof params.text === "string" ? params.text : "";
      if (text && key) throw new PageError("BAD_REQUEST", t("key 和 text 只能给一个。", "Give key or text, not both."));
      if (!text && !key) throw new PageError("BAD_REQUEST", t("没有指定按键或文本。", "No key or text was given."));
      const target = targetFrom(params, false);
      const { frame } = await resolveTargetFrame(tabId, runtime, params.frame, params.ref);
      if (target) await untilReady(tabId, runtime, frame, target, () => focusExpression(target), waitBudget(params), signal);
      armDialog(runtime, params.dialog);
      let dialogResult: { dialog?: DialogRecord } = {};
      let typed = 0;
      try {
        if (text) {
          const delay = Math.min(500, Math.max(0, typeof params.delay_ms === "number" ? Math.floor(params.delay_ms) : 0));
          typed = await typeText(tabId, text, delay, signal);
        } else {
          const command = typeof params.command === "string" ? params.command : undefined;
          await pressKey(tabId, key, command);
        }
        await sleep(20);
      } finally {
        dialogResult = finishDialog(runtime);
      }
      return { ok: true, ...(typed > 0 ? { typed } : {}), ...dialogResult };
    }
    case "page.scroll": {
      const runtime = await requireAttached(tabId);
      const target = targetFrom(params, false);
      const { frame, all } = await resolveTargetFrame(tabId, runtime, params.frame, params.ref);
      const amount = Math.min(3000, Math.max(1, typeof params.amount === "number" ? Math.floor(params.amount) : 600));
      const direction =
        params.direction === "up" || params.direction === "left" || params.direction === "right"
          ? params.direction
          : "down";
      const deltaX = direction === "left" ? -amount : direction === "right" ? amount : 0;
      const deltaY = direction === "up" ? -amount : direction === "down" ? amount : 0;
      let x: number;
      let y: number;
      if (target) {
        const box = await untilReady(
          tabId,
          runtime,
          frame,
          target,
          () => boxExpression(target, true, true),
          waitBudget(params),
          signal,
        );
        const offset = frame.alias === "f0" ? { x: 0, y: 0 } : await frameViewportRect(tabId, runtime, frame, all, true);
        x = Math.max(1, Math.floor(offset.x + (typeof box.x === "number" ? box.x : 0)));
        y = Math.max(1, Math.floor(offset.y + (typeof box.y === "number" ? box.y : 0)));
      } else {
        const rect = await frameViewportRect(tabId, runtime, frame, all, true);
        x = Math.max(1, Math.floor(rect.x + rect.w / 2));
        y = Math.max(1, Math.floor(rect.y + rect.h / 2));
      }
      await cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX, deltaY });
      await sleep(60);
      if (target) {
        return (await evaluateInFrame(tabId, runtime, frame, containerScrollInfoExpression(target))) ?? {};
      }
      return (await evaluateInFrame(tabId, runtime, frame, scrollInfoExpression)) ?? {};
    }
    default:
      throw new PageError("UNKNOWN_METHOD", `unknown method ${method}`);
  }
}
