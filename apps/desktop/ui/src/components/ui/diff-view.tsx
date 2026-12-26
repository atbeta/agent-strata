import { createEffect, createMemo, createSignal, For, on, Show } from "solid-js";
import {
  buildSplitRows,
  buildUnifiedRows,
  foldSplitRows,
  foldUnifiedRows,
  highlightDiffLine,
  measurePatch,
  type InlinePart,
  type SplitDiffRow,
  type SplitDisplayRow,
  type UnifiedDiffRow,
  type UnifiedDisplayRow,
} from "@/diff-model";
import { Icon } from "@/icons";
import { num, t } from "@/i18n";

/**
 * Rows one press of a fold expander reveals.
 *
 * A folded run can hold tens of thousands of lines — the model already holds
 * them, folding only saves rendering — and one click inserting all of them
 * blocks the frame for as long as that takes.
 */
const REVEAL_CHUNK = 200;

function rowBg(kind: "add" | "del" | "ctx" | "empty"): string {
  if (kind === "add") return "bg-diff-add-bg";
  if (kind === "del") return "bg-diff-del-bg";
  if (kind === "empty") return "bg-muted/20";
  return "";
}

function signClass(kind: "add" | "del" | "ctx" | "empty"): string {
  if (kind === "add") return "text-diff-add-fg";
  if (kind === "del") return "text-diff-del-fg";
  return "text-muted-foreground/50";
}

function emphBg(kind: "add" | "del" | "ctx" | "empty"): string {
  if (kind === "add") return "rounded-[2px] bg-diff-add-fg/25";
  if (kind === "del") return "rounded-[2px] bg-diff-del-fg/25";
  return "";
}

function DiffCode(props: {
  text: string;
  file?: string;
  kind: "add" | "del" | "ctx" | "empty";
  inline?: InlinePart[];
  wrap?: boolean;
}) {
  const segments = createMemo(() => highlightDiffLine(props.text, props.file, props.inline));
  const emph = () => emphBg(props.kind);
  return (
    <span
      class={`code-content min-w-0 flex-1 font-mono text-2xs leading-relaxed ${
        props.wrap ? "whitespace-pre-wrap break-all" : "whitespace-pre"
      } ${props.kind === "ctx" ? "text-foreground/80" : "text-foreground"}`}
    >
      <Show when={segments().length > 0} fallback=" ">
        <For each={segments()}>
          {(seg) => (
            <span class={`${seg.tok !== "plain" ? `tok-${seg.tok}` : ""} ${seg.emph ? emph() : ""}`}>
              {seg.text}
            </span>
          )}
        </For>
      </Show>
    </span>
  );
}

function HunkBanner(props: { range: string; context?: string }) {
  return (
    <div class="flex items-center gap-2 border-y border-border/40 bg-muted/35 px-2.5 py-1 font-mono text-2xs text-muted-foreground first:border-t-0">
      <span class="shrink-0 text-syntax-keyword">{props.range}</span>
      <Show when={props.context}>
        {(ctx) => <span class="min-w-0 truncate text-muted-foreground/85">{ctx()}</span>}
      </Show>
    </div>
  );
}

function citeText(file: string, line: number, kind: "add" | "del" | "ctx"): string {
  const key = kind === "del" ? "review.cite.removed" : "review.cite";
  return t(key, { file, line });
}

function UnifiedRow(props: {
  row: Extract<UnifiedDiffRow, { kind: "add" | "del" | "ctx" }>;
  file?: string;
  wrap?: boolean;
  onCite?: (note: string) => void;
}) {
  const r = () => props.row;
  const targetLine = () => (r().kind === "del" ? r().oldLine : r().newLine ?? r().oldLine);
  const canCite = () => Boolean(props.onCite && props.file && targetLine() !== undefined && targetLine()! > 0);
  const mark = () => (r().kind === "add" ? "+" : r().kind === "del" ? "−" : " ");
  const triggerCite = () => {
    const line = targetLine();
    if (props.onCite && props.file && line !== undefined && line > 0) {
      props.onCite(citeText(props.file, line, r().kind));
    }
  };

  return (
    <div class={`group flex items-stretch ${rowBg(r().kind)} ${canCite() ? "hover:brightness-110" : ""}`}>
      <span
        aria-hidden="true"
        class="w-9 shrink-0 select-none border-r border-border/30 pr-1.5 text-right font-mono text-2xs leading-relaxed text-muted-foreground/55 tabular-nums"
      >
        {r().oldLine && r().oldLine! > 0 ? r().oldLine : ""}
      </span>
      <span
        aria-hidden="true"
        class="w-9 shrink-0 select-none border-r border-border/30 pr-1.5 text-right font-mono text-2xs leading-relaxed text-muted-foreground/55 tabular-nums"
      >
        {r().newLine && r().newLine! > 0 ? r().newLine : ""}
      </span>
      <Show
        when={canCite()}
        fallback={
          <span
            aria-hidden="true"
            class={`w-4 shrink-0 select-none text-center font-mono text-2xs leading-relaxed ${signClass(r().kind)}`}
          >
            {mark()}
          </span>
        }
      >
        <button
          type="button"
          class={`w-4 shrink-0 select-none text-center font-mono text-2xs leading-relaxed transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring ${signClass(r().kind)}`}
          aria-label={t("review.comment")}
          title={t("review.comment")}
          onClick={triggerCite}
        >
          <span class="group-hover:hidden">{mark()}</span>
          <span class="hidden font-sans font-semibold text-primary group-hover:inline">+</span>
        </button>
      </Show>
      <div class="min-w-0 flex-1 pr-2">
        <DiffCode text={r().text} file={props.file} kind={r().kind} inline={r().inline} wrap={props.wrap} />
      </div>
    </div>
  );
}

function SplitSide(props: {
  cell: Extract<SplitDiffRow, { kind: "pair" }>["left"];
  file?: string;
  wrap?: boolean;
  onCite?: (note: string) => void;
}) {
  const c = () => props.cell;
  const canCite = () => Boolean(props.onCite && props.file && c().kind !== "empty" && c().line !== undefined && c().line! > 0);
  const mark = () => (c().kind === "add" ? "+" : c().kind === "del" ? "−" : " ");
  const triggerCite = () => {
    const line = c().line;
    if (props.onCite && props.file && c().kind !== "empty" && line !== undefined && line > 0) {
      props.onCite(citeText(props.file, line, c().kind as "add" | "del" | "ctx"));
    }
  };

  return (
    <div class={`group flex min-w-0 items-stretch ${rowBg(c().kind)}`}>
      <span
        aria-hidden="true"
        class="w-9 shrink-0 select-none border-r border-border/30 pr-1.5 text-right font-mono text-2xs leading-relaxed text-muted-foreground/55 tabular-nums"
      >
        {c().line && c().line! > 0 ? c().line : ""}
      </span>
      <Show
        when={canCite()}
        fallback={
          <span
            aria-hidden="true"
            class={`w-4 shrink-0 select-none text-center font-mono text-2xs leading-relaxed ${signClass(c().kind)}`}
          >
            {mark()}
          </span>
        }
      >
        <button
          type="button"
          class={`w-4 shrink-0 select-none text-center font-mono text-2xs leading-relaxed transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring ${signClass(c().kind)}`}
          aria-label={t("review.comment")}
          title={t("review.comment")}
          onClick={triggerCite}
        >
          <span class="group-hover:hidden">{mark()}</span>
          <span class="hidden font-sans font-semibold text-primary group-hover:inline">+</span>
        </button>
      </Show>
      <div class="min-w-0 flex-1 pr-2">
        <DiffCode text={c().text} file={props.file} kind={c().kind} inline={c().inline} wrap={props.wrap} />
      </div>
    </div>
  );
}

/**
 * The control a folded run leaves behind.
 *
 * It stays in place for the whole life of the fold — counting down what is
 * still hidden, then collapsing what was revealed — because a control that
 * removes itself drops keyboard focus onto `<body>` mid-read.
 */
function FoldExpander(props: { count: number; onExpand: () => void; onCollapse: () => void }) {
  const done = () => props.count <= 0;
  return (
    <button
      type="button"
      aria-expanded={done()}
      class="flex w-full items-center gap-2 border-y border-border/35 bg-muted/20 px-2.5 py-1 text-left font-mono text-2xs text-muted-foreground transition-colors hover:bg-muted/45 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
      onClick={() => (done() ? props.onCollapse() : props.onExpand())}
    >
      <Icon name={done() ? "collapse-all" : "expand-all"} class="size-3 shrink-0" />
      <span>{done() ? t("changes.collapseContext") : t("changes.expandContext", { n: props.count })}</span>
    </button>
  );
}

/** What stands in for a patch too large to render row by row. */
function OversizedNotice(props: { file?: string; lines: number }) {
  return (
    <div class="px-3 py-4 text-2xs text-muted-foreground">
      <Show when={props.file}>
        {(file) => <p class="truncate font-mono text-foreground/85">{file()}</p>}
      </Show>
      <p class="mt-1">{t("changes.tooLarge", { lines: num(props.lines) })}</p>
    </div>
  );
}

/**
 * Shared diff surface for both session edits and repo/branch reviews: dual line
 * numbers, hunk separators, collapsible unchanged context, syntax highlighting,
 * inline word diffs, optional wrapping, and click-to-cite line triggers.
 */
export function DiffView(props: {
  patch: string;
  file?: string;
  layout?: "unified" | "split";
  wrap?: boolean;
  onCite?: (note: string) => void;
}) {
  const [revealed, setRevealed] = createSignal<Record<string, number>>({});
  createEffect(on(() => `${props.file ?? ""}:${props.patch}`, () => setRevealed({})));
  const revealMore = (id: string, total: number) =>
    setRevealed((prev) => ({ ...prev, [id]: Math.min(total, (prev[id] ?? 0) + REVEAL_CHUNK) }));
  const hideAll = (id: string) => setRevealed((prev) => ({ ...prev, [id]: 0 }));

  const size = createMemo(() => measurePatch(props.patch));
  const unifiedRows = createMemo<UnifiedDisplayRow[]>(() =>
    props.layout === "split" || size().oversized ? [] : foldUnifiedRows(buildUnifiedRows(props.patch)),
  );
  const splitRows = createMemo<SplitDisplayRow[]>(() =>
    props.layout === "split" && !size().oversized ? foldSplitRows(buildSplitRows(props.patch)) : [],
  );

  return (
    <div class={props.wrap ? "w-full min-w-0" : "min-w-full w-max"}>
      <Show
        when={!size().oversized}
        fallback={<OversizedNotice file={props.file} lines={size().lines} />}
      >
        <Show
          when={props.layout === "split"}
          fallback={
            <For each={unifiedRows()}>
              {(row) => {
                if (row.kind === "hunk") return <HunkBanner range={row.range} context={row.context} />;
                if (row.kind === "fold") {
                  const total = row.rows.length;
                  const shown = () => Math.min(total, revealed()[row.id] ?? 0);
                  return (
                    <>
                      <For each={row.rows.slice(0, shown())}>
                        {(ctx) => (
                          <UnifiedRow row={ctx} file={props.file} wrap={props.wrap} onCite={props.onCite} />
                        )}
                      </For>
                      <FoldExpander
                        count={total - shown()}
                        onExpand={() => revealMore(row.id, total)}
                        onCollapse={() => hideAll(row.id)}
                      />
                    </>
                  );
                }
                return <UnifiedRow row={row} file={props.file} wrap={props.wrap} onCite={props.onCite} />;
              }}
            </For>
          }
        >
          <For each={splitRows()}>
            {(row) => {
              if (row.kind === "hunk") return <HunkBanner range={row.range} context={row.context} />;
              if (row.kind === "fold") {
                const total = row.rows.length;
                const shown = () => Math.min(total, revealed()[row.id] ?? 0);
                return (
                  <>
                    <For each={row.rows.slice(0, shown())}>
                      {(pair) => (
                        <div class="grid grid-cols-2 divide-x divide-border/50">
                          <SplitSide cell={pair.left} file={props.file} wrap={props.wrap} onCite={props.onCite} />
                          <SplitSide cell={pair.right} file={props.file} wrap={props.wrap} onCite={props.onCite} />
                        </div>
                      )}
                    </For>
                    <FoldExpander
                      count={total - shown()}
                      onExpand={() => revealMore(row.id, total)}
                      onCollapse={() => hideAll(row.id)}
                    />
                  </>
                );
              }
              return (
                <div class="grid grid-cols-2 divide-x divide-border/50">
                  <SplitSide cell={row.left} file={props.file} wrap={props.wrap} onCite={props.onCite} />
                  <SplitSide cell={row.right} file={props.file} wrap={props.wrap} onCite={props.onCite} />
                </div>
              );
            }}
          </For>
        </Show>
      </Show>
    </div>
  );
}
