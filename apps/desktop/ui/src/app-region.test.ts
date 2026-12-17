import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const css = readFileSync(join(import.meta.dir, "theme.css"), "utf8");

describe("app-region", () => {
  test("controls inside a drag strip opt out of dragging", () => {
    expect(css).toContain(
      '[data-tauri-drag-region] :is(button, a, input, textarea, select, label, [role="button"])',
    );
  });

  test("portaled layers keep the opt-out, but their scrolling search results do not", () => {
    // WebView2 keeps a native window per element that names an app-region.
    // Marking every button in the command palette's portaled result list gave
    // every card control one, so a wheel over the list rebuilt them for the
    // whole window on every frame. The list is not over the caption strip;
    // the rest of the portaled layer still opts out so it can be.
    expect(css).toContain(
      'body > :not(#root) :is(button, a, input, textarea, select, label, [role="button"]):not([data-search-results] *)',
    );
  });
});
