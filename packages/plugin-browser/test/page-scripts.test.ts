import { expect, test } from "bun:test";
import * as scripts from "../extension/src/page-scripts";

// The page expressions are assembled from shared pieces, so a name used twice
// only fails when a page evaluates the result. Parsing them catches that here.
const target = { selector: "#a >>> b[name=\"x\"]" };
const expressions: Record<string, string> = {
  snapshot: scripts.snapshotExpression(200, true, "f1", "with-text", { ref: "e1" }, 5),
  box: scripts.boxExpression(target, true, false, { x: 1, y: 2 }),
  boxWithoutScroll: scripts.boxExpression({ text: "it's `quoted` ${here}", exact: true }, false),
  dragProbe: scripts.DRAG_PROBE_EXPRESSION,
  scroll: scripts.containerScrollInfoExpression(target),
  observer: scripts.TEXT_OBSERVER_SCRIPT,
  fill: scripts.fillExpression(target, "a\n\"b\""),
  fillProbe: scripts.fillExpression(target, "a", true),
  insertHtml: scripts.insertHtmlExpression(target, { safe: "<p>a</p>", plain: "a" }, true, 100),
  insertHtmlNewBlock: scripts.insertHtmlExpression(target, { safe: "<p>b</p>", plain: "b" }, false, 100, "new-block"),
  pasteSecret: scripts.pasteSecretExpression(target, "not-a-real-secret", true),
  setChecked: scripts.setCheckedExpression(target, true),
  focus: scripts.focusExpression({ ref: "e1" }),
  focusSelect: scripts.focusSelectExpression(target, true),
  readText: scripts.readTextExpression(undefined, "text", 0, 100),
  readHtml: scripts.readTextExpression(target, "html", 0, 100),
  fileInput: scripts.fileInputProbeExpression(target),
  element: scripts.resolveElementExpression(target),
  raf: scripts.rafSampleExpression(),
  wait: scripts.waitExpression({ text: "a", text_gone: "b", selector: "#c", state: "visible", url_contains: "d" }),
  waitForNothing: scripts.waitExpression({}),
};

for (const [name, source] of Object.entries(expressions)) {
  test(`the ${name} expression parses`, () => {
    expect(() => new Function(source.startsWith("(") || source.startsWith("new") ? `return ${source}` : source)).not.toThrow();
  });
}