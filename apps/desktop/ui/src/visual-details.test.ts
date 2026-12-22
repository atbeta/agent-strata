import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";

const read = (name: string) => readFileSync(join(import.meta.dir, name), "utf8");

describe("visual details", () => {
  test("trend days use the named type scale and expose their values to focus and screen readers", () => {
    const source = read("fleet-view.tsx");
    const chart = source.slice(source.indexOf("function TrendChart"), source.indexOf("function labelled"));
    expect(chart).not.toContain("text-[10px]");
    expect(chart).toContain("text-2xs");
    expect(chart).toContain("tabIndex={0}");
    expect(chart).toContain('role="img"');
    expect(chart).toContain("aria-label={label}");
    expect(chart).toContain("flex-col items-center justify-end");
    expect(chart).not.toContain("text-muted-foreground/60");
  });

  test("fleet responds to the main column and names its rank radio group", () => {
    const source = read("fleet-view.tsx");
    expect(source).toContain("@min-[768px]/main:grid-cols-[minmax(0,1fr)_minmax(16rem,20rem)]");
    // A fluid trend beside a fixed-width composition rail.
    expect(source).toContain("@min-[768px]/main:grid-cols-[minmax(0,1fr)_248px]");
    expect(source).toContain('Tip label={t("info.tool_calls.failed"');
    expect(source).not.toContain("text-status-error");
    // The period picker is a segmented radio control, not four KPI tiles.
    expect(source).toContain('role="radiogroup"');
    expect(source).toContain("period-option");
    expect(source).toContain("@max-[768px]/main:border-t");
    expect(source).toContain('kind="radio"');
    expect(source).toContain('label={t("fleet.rank")}');
    expect(source).not.toContain("md:grid-cols");
    expect(source).not.toContain("sm:grid-cols");
  });

  test("fleet surfaces share card and page header primitives", () => {
    for (const file of ["fleet-view.tsx", "fleet-dev.tsx"]) {
      const source = read(file);
      expect(source, file).toContain('from "@/components/ui/card"');
      expect(source, file).toContain("PageSectionHeader");
      // A card built by hand again is the regression; class order is not.
      for (const match of source.matchAll(/class="([^"]*)"/g)) {
        const set = new Set((match[1] ?? "").split(/\s+/).filter(Boolean));
        const handBuilt = set.has("rounded-lg") && set.has("border") && set.has("bg-card");
        expect(handBuilt, `${file}: ${match[0]}`).toBe(false);
      }
    }
  });

  test("fleet status groups expand and usage failures preserve honest data", () => {
    const source = read("fleet-view.tsx");
    expect(source).toContain("aria-expanded={expanded()}");
    expect(source).toContain('t("fleet.status.all"');
    expect(source).toContain('t("fleet.status.less")');
    expect(source).toContain("const buckets = () => lastBuckets();");
    expect(source).toContain("setLastBuckets(rows)");
    expect(source).toContain("refetch: refetchDaily");
    expect(source).toContain('title={t("fleet.usage.failed")}');
    expect(source).toContain('t("fleet.usage.stale")');
  });

  test("fleet process failures stay visible without discarding the last result", () => {
    const source = read("fleet-dev.tsx");
    expect(source).toContain("lastProcesses().filter");
    expect(source).toContain("setLastProcesses(rows)");
    expect(source).toContain("live().length > 0 || processes.error");
    expect(source).toContain('title={t("fleet.dev.failed")}');
    expect(source).toContain('t("fleet.dev.stale")');
    expect(source).not.toContain(".catch(() => []");
  });

  test("compare uses shared states and stacks both two-column grids in the main container", () => {
    const source = read("compare.tsx");
    expect(source).not.toContain("<main");
    expect(source).toContain('fallback={<EmptyState icon="loading" title={t("compare.loading")} />}');
    expect(source).toContain("onClick={() => void refetch()}");
    expect(source).toContain("when={c().turn_pairs.length > 0}");
    expect(source.match(/@min-\[560px\]\/main:grid-cols-2/g)).toHaveLength(2);
    expect(source).toContain("break-words");
  });

  test("the color scheme stays a plain segmented control, separate from the theme", () => {
    const source = read("settings.tsx");
    const scheme = source.slice(
      source.indexOf('<Row label={t("settings.scheme")}>'),
      source.indexOf('<Row label={t("settings.theme")}'),
    );
    expect(scheme).toContain("options={SCHEMES()}");
    expect(scheme).not.toContain("swatch");
    expect(scheme).not.toContain("linear-gradient");

    const theme = source.slice(
      source.indexOf('<Row label={t("settings.theme")}'),
      source.indexOf('label={t("settings.language")}'),
    );
    expect(theme).toContain("<ThemePicker");
    expect(theme).toContain("scheme={resolvedScheme(scheme())}");

    const segmented = read("settings-blocks.tsx");
    expect(segmented).not.toContain("option.swatch");
  });

  test("first paint applies the same content preferences and CJK font fallbacks", () => {
    const source = readFileSync(join(import.meta.dir, "../index.html"), "utf8");
    expect(source).toContain("root.dataset.contentSize = sizeKey");
    expect(source).toContain('root.style.setProperty("--content-size", sizes[sizeKey].prose)');
    expect(source).toContain('root.style.setProperty("--code-size", sizes[sizeKey].code)');
    expect(source).toContain("root.dataset.codeLeading = fonts.leading");
    expect(source).toContain('root.style.setProperty("--code-leading", leads[fonts.leading])');
    expect(source).toContain('root.dataset.codeLigatures = "off"');
    expect(source).toContain('"PingFang SC"');
    expect(source).toContain('"Noto Sans Mono CJK SC"');
    expect(source).not.toContain("root.dataset.codeSize");
    expect(source).toContain(String.raw`/^[\p{L}\p{N} ._-]+$/u`);
  });

  test("a settings group title sits above its description", () => {
    const source = read("settings-blocks.tsx");
    const group = source.slice(source.indexOf("export function Group"), source.indexOf("export function Card"));
    expect(group).toContain('class="text-xs font-medium text-foreground"');
    expect(group).toContain('class="mt-1.5 text-2xs leading-5 text-muted-foreground"');
  });

  test("stop is a filled block, not an outline that reads as a square", () => {
    const icons = read("icons.tsx");
    const stop = icons.slice(icons.indexOf('if (name === "stop")'), icons.indexOf('if (name === "plus")'));
    expect(stop).toContain('fill="currentColor"');
    expect(stop).toContain('stroke="none"');
  });
});
