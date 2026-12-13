import { createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { copyText } from "./clipboard";
import { ansiRuns, stripAnsi } from "./ansi";
import { grammarFor, guessGrammar, tokenize, tokenizeDiff, tokenizeLogMarkers } from "./highlight";
import { asStructure, looksStructured } from "./structure";
import { JsonView } from "./json-view";
import { t } from "./i18n";
import { Icon } from "./icons";
import { Tip } from "./tip";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * A framed block for a tool payload. Structure renders as a tree, text renders
 * as highlighted mono, and terminal escapes are gone before either sees it.
 */

function CopyButton(props: { text: string; iconLabel?: string }) {
  const [done, setDone] = createSignal(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(timer));
  const copy = async () => {
    if (!(await copyText(props.text))) return;
    clearTimeout(timer);
    setDone(true);
    timer = setTimeout(() => setDone(false), 1200);
  };

  if (props.iconLabel) {
    const label = () => done() ? t("payload.copied") : props.iconLabel!;
    return (
      <Tip label={label()}>
        <Button type="button" variant="icon" size="icon-xs" aria-label={label()} onClick={copy}>
          <Icon name={done() ? "check" : "copy"} class={cn("size-3.5", done() && "text-status-active")} />
        </Button>
      </Tip>
    );
  }

  return (
    <Button
      type="button"
      variant="icon"
      size="xs"
      class="rounded-sm px-1.5 opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
      onClick={copy}
    >
      {done() ? t("payload.copied") : t("payload.copy")}
    </Button>
  );
}

export function CodeTokens(props: { source: string; label?: string; shell?: boolean }) {
  // A tool that coloured its own output knew which lines mattered; keep that
  // and do not guess a language on top of it.
  const runs = createMemo(() => ansiRuns(props.source));
  const tokens = createMemo(() => {
    const src = stripAnsi(props.source);
    const diff = tokenizeDiff(src);
    if (diff) return diff;
    const grammar = grammarFor(props.label) ?? guessGrammar(src);
    // Plain machine output still has landmarks: the level word in a log line.
    if (grammar === null && props.shell) {
      const marked = tokenizeLogMarkers(src);
      if (marked) return marked;
    }
    return tokenize(src, grammar);
  });
  return (
    <Show
      when={runs()}
      fallback={
        <For each={tokens()}>
          {(token) => (
            <Show when={token.kind !== "plain"} fallback={token.text}>
              <span class={`tok-${token.kind}`}>{token.text}</span>
            </Show>
          )}
        </For>
      }
    >
      {(list) => (
        <For each={list()}>
          {(run) => (
            <Show when={run.tone} fallback={run.text}>
              <span class={run.tone}>{run.text}</span>
            </Show>
          )}
        </For>
      )}
    </Show>
  );
}

function Code(props: {
  source: string;
  label?: string;
  /** A shell call's output: level words in it are worth a tint. */
  shell?: boolean;
  maxHeight?: string;
  class?: string;
  elevated?: boolean;
  /** A failed call's output. The frame takes the destructive tint so the
      well reads as the error it is before a word of it is parsed. */
  danger?: boolean;
}) {
  return (
    <pre
      class={cn(
        "group overflow-auto whitespace-pre-wrap break-words rounded-lg p-3 font-mono text-2xs leading-5 text-foreground/85",
        props.elevated !== false && "surface-card",
        props.danger
          ? "border border-destructive/25 bg-destructive/6"
          : "border border-border bg-code-surface",
        props.class,
        props.maxHeight ?? "max-h-96",
      )}
    >
      <code>
        <CodeTokens source={props.source} label={props.label} shell={props.shell} />
      </code>
    </pre>
  );
}

/**
 * Render whatever a tool call carried. `input` and `result` reach the UI as raw
 * event data, so the shape is decided here rather than upstream: anything that
 * parses as a JSON object or array becomes a tree, everything else stays text.
 */
export function Payload(props: {
  value: unknown;
  label?: string;
  maxHeight?: string;
  empty?: string;
  danger?: boolean;
}) {
  const structured = createMemo(() => looksStructured(props.value));
  const parsed = createMemo(() => (structured() ? asStructure(props.value) : undefined));

  return (
    <Show
      when={props.value !== undefined && props.value !== null && props.value !== ""}
      fallback={<p class="text-xs text-muted-foreground">{props.empty ?? t("payload.empty")}</p>}
    >
      <Show
        when={structured()}
        fallback={
          <Code
            source={String(props.value)}
            label={props.label}
            maxHeight={props.maxHeight}
            danger={props.danger}
          />
        }
      >
        <div
          class={`surface-card overflow-auto rounded-lg border p-2 ${
            props.danger ? "border-destructive/25 bg-destructive/6" : "border-border bg-code-surface"
          } ${props.maxHeight ?? "max-h-96"}`}
        >
          <JsonView value={parsed()} />
        </div>
      </Show>
    </Show>
  );
}

export { Code, CopyButton };