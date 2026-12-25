import { afterEach, expect, test, vi } from "vitest";
import { render } from "solid-js/web";
import type { ReviewDiff } from "./api";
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
