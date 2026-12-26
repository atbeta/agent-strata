import { afterEach, expect, test, vi } from "vitest";
import { render } from "solid-js/web";
import type { ReviewDiff } from "./api";
import { DiffBlock } from "./diff";
import { ReviewPane } from "./review";
import { setLocale } from "./i18n";

let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
  setLocale("zh");
});

const SAMPLE_FILES: ReviewDiff[] = [
  {
    file: "src/first.ts",
    status: "modified",
    additions: 1,
    deletions: 1,
    patch: "@@ -10,3 +10,3 @@ export function demo()\n const a = 1;\n-const b = oldVal;\n+const b = newVal;\n return a + b;\n",
  },
  {
    file: "src/second.ts",
    status: "added",
    additions: 2,
    deletions: 0,
    patch: "@@ -0,0 +1,2 @@\n+export const ok = true;\n+export const n = 1;\n",
  },
  {
    file: "docs/readme.md",
    status: "modified",
    additions: 1,
    deletions: 0,
    patch: "@@ -1,1 +1,2 @@\n # Title\n+More\n",
  },
  {
    file: "src/fourth.ts",
    status: "deleted",
    additions: 0,
    deletions: 1,
    patch: "@@ -1,1 +0,0 @@\n-legacy();\n",
  },
];

test("ReviewPane renders hunk headers, line numbers, file filter, navigation, and line citations", async () => {
  setLocale("zh");
  const cited: string[] = [];
  const openedInFiles: string[] = [];
  const host = document.body.appendChild(document.createElement("div"));

  dispose = render(
    () => (
      <ReviewPane
        files={SAMPLE_FILES}
        layout="unified"
        workspace="/repo"
        onOpenInFiles={(p) => openedInFiles.push(p)}
        onComment={(note) => cited.push(note)}
      />
    ),
    host,
  );

  // Summary bar shows totals across all files.
  expect(host.textContent).toContain("4 个文件");
  expect(host.textContent).toContain("+4");
  expect(host.textContent).toContain("−2");

  // Hunk header and line numbers are visible in unified mode.
  expect(host.textContent).toContain("@@ -10,3 +10,3 @@");
  expect(host.textContent).toContain("export function demo()");
  expect(host.textContent).toContain("10");
  expect(host.textContent).toContain("11");

  // Clicking a line cite button emits the file + line citation.
  const citeButtons = host.querySelectorAll<HTMLButtonElement>('button[aria-label="在输入框中引用此行"]');
  expect(citeButtons.length).toBeGreaterThan(0);
  citeButtons[1]!.click();
  expect(cited).toHaveLength(1);
  expect(cited[0]).toContain("src/first.ts");
  expect(cited[0]).toContain("11");

  // Next file button advances selection to src/second.ts.
  const nextBtn = host.querySelector<HTMLButtonElement>('button[aria-label="下一个文件"]');
  expect(nextBtn).not.toBeNull();
  nextBtn!.click();
  await vi.waitFor(() => expect(host.textContent).toContain("export const ok = true;"));

  // Open in Files forwards the currently selected file path.
  host.querySelector<HTMLButtonElement>('button[aria-label="在文件中查看"]')!.click();
  expect(openedInFiles).toEqual(["src/second.ts"]);

  // Path filter narrows the file list cleanly.
  const filter = host.querySelector<HTMLInputElement>('input[aria-label="筛选文件路径…"]');
  expect(filter).not.toBeNull();
  filter!.value = "readme";
  filter!.dispatchEvent(new Event("input", { bubbles: true }));
  await vi.waitFor(() => expect(host.textContent).toContain("1 / 4 个文件"));
  expect(host.querySelectorAll("li")).toHaveLength(1);
});

test("ReviewPane folds long unchanged context stretches and omits zero-side diff stats", async () => {
  setLocale("zh");
  const patch = [
    "@@ -1,20 +1,21 @@",
    ...Array.from({ length: 14 }, (_, i) => ` untouched line ${i + 1}`),
    "+newly added line",
    ...Array.from({ length: 6 }, (_, i) => ` bottom line ${i + 1}`),
  ].join("\n");
  const host = document.body.appendChild(document.createElement("div"));

  dispose = render(
    () => (
      <ReviewPane
        files={[{ file: "docs/guide.md", status: "modified", additions: 1, deletions: 0, patch }]}
        layout="unified"
        onComment={() => {}}
      />
    ),
    host,
  );

  // Zero deletions are omitted instead of printing −0.
  expect(host.textContent).toContain("+1");
  expect(host.textContent).not.toContain("−0");

  // Long leading context is folded until expanded.
  expect(host.textContent).toContain("newly added line");
  expect(host.textContent).not.toContain("untouched line 5");
  const expander = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("展开 11 行未改动内容"));
  expect(expander).toBeDefined();
  expander!.click();
  await vi.waitFor(() => expect(host.textContent).toContain("untouched line 5"));
});

test("DiffBlock grows its bordered shell with the content instead of clipping a long line", () => {
  setLocale("zh");
  const patch = `@@ -1,1 +1,1 @@\n+${"x".repeat(400)}`;
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <DiffBlock patch={patch} file="src/wide.ts" />, host);

  // The bordered box is what used to clip: it cannot, or the ancestor
  // `overflow-x-auto` never sees the overflow a long line creates.
  const shell = host.firstElementChild as HTMLElement;
  expect(shell.className).toContain("border-border/50");
  expect(shell.className).toContain("w-max");
  expect(shell.className).toContain("min-w-full");
  expect(shell.className).not.toContain("overflow-hidden");
  expect(host.querySelector(".code-content")?.className).toContain("whitespace-pre");

  // Wrapping on, nothing may ask for more width than the panel has.
  const wrapHost = document.body.appendChild(document.createElement("div"));
  const disposeWrap = render(() => <DiffBlock patch={patch} file="src/wide.ts" wrap />, wrapHost);
  const wrapShell = wrapHost.firstElementChild as HTMLElement;
  expect(wrapShell.className).toContain("w-full");
  expect(wrapShell.className).not.toContain("w-max");
  expect(wrapHost.querySelector(".code-content")?.className).toContain("whitespace-pre-wrap");
  disposeWrap();
});

test("a folded run reveals a bounded chunk per press and keeps its control in place", async () => {
  setLocale("zh");
  const patch = [
    "@@ -1,600 +1,601 @@",
    ...Array.from({ length: 600 }, (_, i) => ` ctx line ${i + 1}`),
    "+added",
  ].join("\n");
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(
    () => (
      <ReviewPane
        files={[{ file: "src/big.ts", status: "modified", additions: 1, deletions: 0, patch }]}
        layout="unified"
        onComment={() => {}}
      />
    ),
    host,
  );

  // 597 hidden lines: the whole run must not land in the DOM on one press.
  expect(host.textContent).not.toContain("ctx line 1");
  const expander = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("展开 597 行未改动内容"))!;
  expect(expander).toBeDefined();
  expander.focus();
  expander.click();
  await vi.waitFor(() => expect(host.textContent).toContain("ctx line 200"));
  expect(host.textContent).not.toContain("ctx line 201");
  expect(expander.textContent).toContain("展开 397 行未改动内容");

  expander.click();
  await vi.waitFor(() => expect(host.textContent).toContain("ctx line 400"));
  expect(host.textContent).not.toContain("ctx line 401");
  expect(expander.textContent).toContain("展开 197 行未改动内容");

  expander.click();
  await vi.waitFor(() => expect(host.textContent).toContain("ctx line 597"));
  // Fully revealed, the control is still the same element — a keyboard reader
  // keeps their focus instead of falling back to <body>.
  expect(expander.isConnected).toBe(true);
  expect(document.activeElement).toBe(expander);
  expect(expander.textContent).toContain("收起未改动内容");

  expander.click();
  await vi.waitFor(() => expect(host.textContent).not.toContain("ctx line 1"));
  expect(expander.textContent).toContain("展开 597 行未改动内容");
});

test("an oversized patch says so instead of rendering every row", () => {
  setLocale("zh");
  const patch = [
    "@@ -0,0 +1,20001 @@",
    ...Array.from({ length: 20001 }, (_, i) => `+generated line ${i + 1}`),
  ].join("\n");
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(
    () => (
      <ReviewPane
        files={[{ file: "src/generated.ts", status: "added", additions: 20001, deletions: 0, patch }]}
        layout="unified"
        onComment={() => {}}
      />
    ),
    host,
  );

  expect(host.textContent).toContain("src/generated.ts");
  expect(host.textContent).toContain("过大");
  expect(host.querySelectorAll(".code-content")).toHaveLength(0);
  // The header's own actions — copy diff, open in Files — are still there.
  expect(host.querySelector('button[aria-label="更多操作"]')).toBeTruthy();
});

test("a file row keeps the root and the path's own separator in its folder line", () => {
  setLocale("zh");
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(
    () => (
      <ReviewPane
        files={[
          { file: "/repo/src/app.ts", status: "modified", additions: 1, deletions: 0, patch: "@@ -1 +1 @@\n-a\n+b" },
          { file: "C:\\repo\\src\\win.ts", status: "modified", additions: 1, deletions: 0, patch: "@@ -1 +1 @@\n-a\n+b" },
        ]}
        layout="unified"
        onComment={() => {}}
      />
    ),
    host,
  );

  const rows = [...host.querySelectorAll("li")];
  expect(rows[0]!.textContent).toContain("/repo/src");
  expect(rows[1]!.textContent).toContain("C:\\repo\\src");
  expect(rows[1]!.textContent).not.toContain("C:/repo");
});
