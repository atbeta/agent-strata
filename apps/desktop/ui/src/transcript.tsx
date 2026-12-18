import { createEffect, createMemo, createSignal, For, Index, Match, on, onCleanup, onMount, Show, Switch, type JSX } from "solid-js";
import { attachmentUrl, type ContentBlock, type ToolCallView, type Turn } from "./api";
import { Button } from "@/components/ui/button";
import { TechnicalDetails } from "@/components/ui/technical-details";
import { ListRow } from "@/components/ui/list-row";
import { RowButton } from "@/components/ui/row-button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { copyImage, copyText, saveImage } from "./clipboard";
import { pathActions } from "./path-link";
import { Icon, type Name } from "./icons";
import { openImage } from "./image-viewer";
import { Md } from "./md";
import { Tip } from "./tip";
import { PendingDots } from "./pending-dots";
import { stripAnsi } from "./ansi";
import { Code, CodeTokens, CopyButton } from "./payload";
import { t, tn } from "./i18n";
import { displayTitle } from "./session-title";
import { cn } from "@/lib/utils";
import { readThinkingOpen } from "./thinking";
import { stableKeys } from "./keyed";
import { useDisclosure } from "./disclosure";
import { bindSearchReveal } from "./search-reveal";
import { createDebouncer } from "./debounce";
import { attributionOf } from "./turn-attribution";
import {
  groupedFlow,
  type ActivityRow,
  type AssistantMessageData,
  type CallEntry,
  type GroupedRow,
  type MessageRow,
  type ThinkingEntry,
  type ToolsRow,
} from "./transcript-grouping";
import {
  assistantNotice,
  classifyReplyError,
  diffStat,
  fmtElapsed,
  rowLatency,
  thinkingDuration,
  hasMessageContent,
  goalMetReply,
  isDiff,
  isInteractiveTool,
  isLengthStop,
  interruptionNotice,
  waitingOnChild,
  messageText,
  splitRelayedPrompt,
  splitScheduledPrompt,
  silentEmptyReply,
  permissionLabel,
  permissionReason,
  permissionVerdict,
  questionAnswers,
  toolStatusLabel,
  thinkingPreview,
  todoItems,
  toolHeadline,
  toolIcon,
  toolRunSummary,
  terminalResult,
  type ToolKind,
} from "./transcript-format";
import { MessageActions } from "./message-actions";
import { clearProgress, progressLabel } from "./plugin-progress";
import { RunStatusLine } from "./run-status";
import type { RunStatus } from "./run-phase";
import type { TurnPart } from "./turn-segments";

/**
 * What a right-click on a picture offers, wherever the picture is.
 *
 * The same three things apply to a markdown image in a reply and to a
 * screenshot a tool produced: look at it, copy its pixels, put it on disk.
 * They used to live inline in `MessageMenu` only, which wrapped messages — so
 * a tool's attachment had no menu at all, and the global handler that
 * suppresses the webview's own menu left a right-click doing nothing.
 */
function ImageMenuItems(props: { src: string; alt?: string }) {
  return (
    <>
      <ContextMenuItem onSelect={() => openImage(props.src, props.alt ?? "")}>
        <Icon name="maximize" class="size-3.5 text-muted-foreground" />
        {t("transcript.image.view")}
      </ContextMenuItem>
      <ContextMenuItem onSelect={() => void copyImage(props.src)}>
        <Icon name="copy" class="size-3.5 text-muted-foreground" />
        {t("transcript.image.copy")}
      </ContextMenuItem>
      <ContextMenuItem onSelect={() => void saveImage(props.src, props.alt)}>
        <Icon name="download" class="size-3.5 text-muted-foreground" />
        {t("transcript.image.save")}
      </ContextMenuItem>
      <ContextMenuSeparator />
    </>
  );
}

/**
 * Right-click actions for pictures inside arbitrary content.
 *
 * `MessageMenu` only wraps messages, so anything drawn elsewhere — a tool's
 * attachments, a generated file preview — had no image actions. This is the
 * same idea narrowed to what those places need: find the picture under the
 * pointer, offer its actions, and let every other right-click fall through to
 * the trigger it would have hit anyway.
 */
function ImageContextMenu(props: { children: JSX.Element }) {
  let ctxImage: HTMLImageElement | undefined;
  return (
    <ContextMenu>
      <ContextMenuTrigger class="contents">
        <div
          class="contents"
          onContextMenu={(e) => {
            ctxImage = e.target instanceof HTMLImageElement ? e.target : undefined;
          }}
        >
          {props.children}
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent class="min-w-40">
        {(() => {
          const img = ctxImage;
          return img ? <ImageMenuItems src={img.currentSrc || img.src} alt={img.alt} /> : null;
        })()}
      </ContextMenuContent>
    </ContextMenu>
  );
}

/**
 * A right-click on a message gets the same things the action row under it
 * offers, plus what a pointer gesture makes natural: copy just the marked
 * text. The trigger keeps `contents` so the message's own box is the surface
 * the menu opens on.
 */
function MessageMenu(props: {
  text: () => string;
  onEdit?: () => void;
  onRevert?: () => void;
  onFork?: () => void;
  onCancel?: () => void;
  children: JSX.Element;
}) {
  /** What the right-click actually landed on — an image asks for image
   *  actions, a path for path actions, not a copy of the text around them.
   *  Read at open time below. */
  let ctxImage: HTMLImageElement | undefined;
  let ctxPath: string | undefined;
  const paths = pathActions();
  return (
    <ContextMenu>
      <ContextMenuTrigger class="contents">
        <div
          class="contents"
          onContextMenu={(e) => {
            ctxImage = e.target instanceof HTMLImageElement ? e.target : undefined;
            ctxPath =
              e.target instanceof Element
                ? (e.target.closest("[data-path]") as HTMLElement | null)?.dataset.path
                : undefined;
          }}
        >
          {props.children}
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent class="min-w-40">
        {(() => {
          const raw = ctxPath;
          const api = paths;
          return raw && api ? (
            <>
              <ContextMenuItem onSelect={() => api.open(raw)}>
                <Icon name="page" class="size-3.5 text-muted-foreground" />
                {t("path.open")}
              </ContextMenuItem>
              <Show when={api.revealable(raw)}>
                <ContextMenuItem onSelect={() => api.reveal(raw)}>
                  <Icon name="folder-open" class="size-3.5 text-muted-foreground" />
                  {t("path.reveal")}
                </ContextMenuItem>
              </Show>
              <ContextMenuItem onSelect={() => void copyText(raw)}>
                <Icon name="copy" class="size-3.5 text-muted-foreground" />
                {t("path.copy")}
              </ContextMenuItem>
              <ContextMenuSeparator />
            </>
          ) : null;
        })()}
        {(() => {
          const img = ctxImage;
          return img ? (
            <ImageMenuItems
              src={img.currentSrc || img.src}
              alt={img.alt}
            />
          ) : null;
        })()}
        {(() => {
          // Read at open time: a selection the pointer just made is what a
          // "copy selection" item is for, and the menu renders lazily.
          const sel = window.getSelection()?.toString().trim() ?? "";
          return sel ? (
            <ContextMenuItem onSelect={() => void copyText(sel)}>
              <Icon name="copy" class="size-3.5 text-muted-foreground" />
              {t("message.copySelection")}
            </ContextMenuItem>
          ) : null;
        })()}
        <Show when={props.text().trim()}>
          <ContextMenuItem onSelect={() => void copyText(props.text())}>
            <Icon name="copy" class="size-3.5 text-muted-foreground" />
            {t("message.copy")}
          </ContextMenuItem>
        </Show>
        <Show when={props.onEdit || props.onRevert || props.onFork || props.onCancel}>
          <ContextMenuSeparator />
        </Show>
        <Show when={props.onEdit}>
          {(edit) => (
            <ContextMenuItem onSelect={() => edit()()}>
              <Icon name="pencil" class="size-3.5 text-muted-foreground" />
              {t("message.edit")}
            </ContextMenuItem>
          )}
        </Show>
        <Show when={props.onCancel}>
          {(cancel) => (
            <ContextMenuItem onSelect={() => cancel()()}>
              <Icon name="x" class="size-3.5 text-muted-foreground" />
              {t("message.queued.cancel")}
            </ContextMenuItem>
          )}
        </Show>
        <Show when={props.onRevert}>
          {(revert) => (
            <ContextMenuItem onSelect={() => revert()()}>
              <Icon name="undo" class="size-3.5 text-muted-foreground" />
              {t("message.revert")}
            </ContextMenuItem>
          )}
        </Show>
        <Show when={props.onFork}>
          {(fork) => (
            <ContextMenuItem onSelect={() => fork()()}>
              <Icon name="fork" class="size-3.5 text-muted-foreground" />
              {t("message.fork")}
            </ContextMenuItem>
          )}
        </Show>
      </ContextMenuContent>
    </ContextMenu>
  );
}

function ThinkingBlock(props: {
  text: string;
  live?: boolean;
  scope?: string;
  startedMs?: number;
  endedMs?: number;
}) {
  const disclosure = useDisclosure();
  const key = () => (props.scope === undefined ? undefined : `thinking:${props.scope}`);
  const chosen = () => {
    const k = key();
    return k === undefined ? undefined : disclosure.get(k);
  };
  const [open, setOpen] = createSignal(chosen() ?? readThinkingOpen());
  onMount(() => {
    const onPref = () => {
      if (chosen() !== undefined) return;
      setOpen(readThinkingOpen());
    };
    window.addEventListener("strata-thinking", onPref);
    onCleanup(() => window.removeEventListener("strata-thinking", onPref));
  });
  let blockEl!: HTMLDivElement;
  const toggle = () => {
    const next = !open();
    const k = key();
    if (k !== undefined) disclosure.set(k, next);
    // Collapsing from a pinned header should land on the collapsed row, not
    // wherever the thought used to end. The header being stuck means the
    // thought's own top is already above the viewport, so pull the row back.
    const stuck =
      !next &&
      blockEl.getBoundingClientRect().top <
        (blockEl.closest(".overflow-y-auto")?.getBoundingClientRect().top ?? -Infinity);
    setOpen(next);
    if (stuck) queueMicrotask(() => blockEl.scrollIntoView({ block: "nearest" }));
  };
  // A live thought shows no time at all — nothing the backend has said yet is
  // a duration, and a client-watched span is a guess. A finished one reports
  // its backend-measured span where a tool row reports its latency.
  const duration = () =>
    props.live ? undefined : thinkingDuration(props.startedMs, props.endedMs);
  return (
    // Same shape as the tool row below — one hanging indent, one inset, one
    // icon column. A thought and a tool call are both collapsed activity with
    // a chevron and they alternate down the stream, so they share the row's
    // exact geometry or the icon column drifts with every other line.
    <div class="-ml-2" data-thought={props.scope} ref={(el) => {
      blockEl = el;
      bindSearchReveal(el, () => setOpen(true));
    }}>
      {/* An open thought can run for a screenful of lines, so its header pins
          to the top of the transcript while the reader scrolls through it and
          releases with the block's own end — the collapse is always at hand
          without a second scrollbar. */}
      <div class={open() ? "sticky top-0 z-10 bg-background" : undefined}>
      <RowButton class="text-xs focus-visible:ring-inset" aria-expanded={open()} onClick={toggle}>
        <Icon
          name="brain"
          class={`size-3.5 shrink-0 ${props.live ? "text-status-active" : "text-muted-foreground"}`}
        />
        <span class="shrink-0 text-xs font-medium text-muted-foreground">
          {props.live ? t("transcript.thinking") : t("transcript.thought")}
        </span>
        <Show when={!open() && thinkingPreview(props.text)}>
          {/* rtl puts the overflow on the left, so a narrow row keeps the
              newest words. The inner bdi draws those words left to right. */}
          <span dir="rtl" class="min-w-0 flex-1 truncate text-left text-xs text-muted-foreground">
            <bdi dir="ltr">{thinkingPreview(props.text)}</bdi>
          </span>
        </Show>
        {/* Duration and chevron ride the same right edge as a tool row's
            latency and chevron — one `ml-auto` cluster, the row's gap-2. */}
        <span class="ml-auto flex shrink-0 items-center gap-2">
          <Show when={duration()}>
            {(d) => (
              <span class="shrink-0 font-mono text-2xs tabular-nums text-faint-foreground">
                {d()}
              </span>
            )}
          </Show>
          <span
            class="inline-flex shrink-0 text-muted-foreground transition-transform"
            style={{ transform: open() ? "none" : "rotate(-90deg)" }}
          >
            <Icon name="chevron" class="size-3" />
          </span>
        </span>
      </RowButton>
      </div>
      <Show when={open()}>
        {/* The body scrolls with the transcript like every other block; the
            pinned header above is what keeps the collapse at hand. A live
            thought just grows — nothing here fights the scroller's follow. */}
        <div class="expand-in ml-[22px] border-l border-border py-1.5 pl-3">
          <Md class="text-xs leading-6 text-muted-foreground" text={props.text} />
        </div>
      </Show>
    </div>
  );
}

/**
 * A file in a message: a mention is a word, an attachment is an object.
 *
 * These are two different things and they used to draw as one. An `@file`
 * mention is a reference inside a sentence, so it stays an inline chip that
 * flows with the text. An attachment is something the reader handed over — it
 * carries its own bytes — and drawing it as the same 12px inline chip made it
 * disappear into the bubble: same tint as the bubble behind it, no height to
 * speak of, nothing to say a file had been sent at all. A screenshot got a
 * thumbnail; a PDF got a line of small grey text.
 *
 * The presence of `mime` is what separates them, and that is not a heuristic:
 * the mapper only puts it on a part that arrived as an upload. A workspace
 * mention has a path instead, and a path already says what the file is.
 */
function FileChip(props: {
  path: string;
  range?: { start: number; end: number };
  mime?: string;
  /**
   * The id of an attachment too big to inline.
   *
   * A screenshot past the cap carries this instead of its bytes. Without it the
   * only trace was a filename, and the one thing a screenshot is for — looking
   * at it — was impossible.
   */
  attachment?: string;
}) {
  const name = () => {
    const parts = props.path.split(/[/\\]/);
    return parts[parts.length - 1] || props.path;
  };
  const range = () =>
    props.range ? `${props.range.start}–${props.range.end}` : undefined;
  const extension = () => {
    const dot = name().lastIndexOf(".");
    return dot > 0 ? name().slice(dot + 1).toUpperCase().slice(0, 5) : undefined;
  };
  /** The declared type, without parameters; what a person would call it. */
  const kind = () => {
    const base = props.mime?.split(";")[0]?.trim().toLowerCase();
    if (!base || base === "application/octet-stream") return undefined;
    return base;
  };
  /**
   * Whether this is a picture the reader can actually open.
   *
   * Both halves matter: a mime that says image, and an id to fetch it by. An
   * inline image never reaches here — it becomes an `image` block instead — so
   * this is specifically the too-big-for-the-event case.
   */
  const previewable = () => Boolean(props.attachment) && Boolean(props.mime?.startsWith("image/"));
  const open = () => {
    if (!props.attachment) return;
    // The URL is minted on demand and revoked by the viewer when it closes:
    // the bytes are megabytes, and a page that never lets go of them is a page
    // that grows for as long as the window stays open.
    void attachmentUrl(props.attachment)
      .then((url) => openImage(url, name()))
      .catch((err) => console.error("could not open the attachment:", err));
  };

  return (
    <Show
      when={props.mime}
      fallback={
        // A mention: part of the sentence, so it stays in the line box.
        <span
          class="my-1 inline-flex max-w-full items-center gap-1.5 rounded-md border border-border bg-secondary/50 px-2 py-0.5 align-middle font-mono text-2xs text-event-file"
          title={props.path}
        >
          <Icon name="files" class="size-3 shrink-0" />
          <span class="truncate">{name()}</span>
          <Show when={range()}>
            <span class="shrink-0 text-muted-foreground">{range()}</span>
          </Show>
        </span>
      }
    >
      {/* An attachment: its own block, with room for the name to be read. */}
      <span
        class={`surface-card my-1.5 flex w-fit max-w-full items-center gap-2.5 rounded-lg border border-border bg-card/70 px-2.5 py-2 transition-[background-color,border-color] ${
          previewable()
            ? "cursor-pointer hover:border-event-file/25 hover:bg-secondary/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            : ""
        }`}
        title={`${props.path}\n${props.mime}`}
        role={previewable() ? "button" : undefined}
        tabindex={previewable() ? 0 : undefined}
        onClick={previewable() ? open : undefined}
        onKeyDown={
          previewable()
            ? (e) => {
                if (e.key !== "Enter" && e.key !== " ") return;
                e.preventDefault();
                open();
              }
            : undefined
        }
      >
        <span class="grid size-8 shrink-0 place-items-center rounded-md border border-event-file/10 bg-event-file/10 text-event-file">
          <Icon name={previewable() ? "eye" : "files"} class="size-4" />
        </span>
        <span class="flex min-w-0 flex-col">
          <span class="truncate text-xs font-medium leading-tight text-foreground">{name()}</span>
          <span class="truncate text-2xs leading-tight text-muted-foreground">
            <Show when={extension()} fallback={kind()}>
              {extension()}
            </Show>
            <Show when={kind()}>
              <span class="text-faint-foreground"> · {kind()}</span>
            </Show>
            <Show when={previewable()}>
              <span class="text-faint-foreground"> · {t("transcript.image.view")}</span>
            </Show>
          </span>
        </span>
      </span>
    </Show>
  );
}

function imageSrc(block: Extract<ContentBlock, { type: "image" }>): string | undefined {
  if (block.uri) return block.uri;
  if (!block.data) return undefined;
  if (block.data.startsWith("data:")) return block.data;
  return `data:${block.mime};base64,${block.data}`;
}

function ImageBlock(props: { block: Extract<ContentBlock, { type: "image" }> }) {
  const src = () => imageSrc(props.block);
  return (
    <Show when={src()} fallback={<p class="my-1 text-xs text-muted-foreground">{t("transcript.image")}</p>}>
      {(s) => (
        <img
          src={s()}
          alt=""
          role="button"
          tabindex={0}
          aria-label={t("transcript.image.view")}
          draggable={false}
          class="surface-card my-2 max-h-80 max-w-full cursor-zoom-in rounded-lg border border-border object-contain focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => openImage(s())}
          onKeyDown={(e) => {
            if (e.key !== "Enter" && e.key !== " ") return;
            e.preventDefault();
            openImage(s());
          }}
        />
      )}
    </Show>
  );
}

function TranscriptBlock(props: {
  block: ContentBlock;
  tight?: boolean;
  live?: boolean;
  scope?: string;
  /** Render text exactly as written — no markdown, no HTML parsing. */
  plain?: boolean;
}) {
  return (
    <Switch>
      <Match when={props.block.type === "thinking" ? props.block : undefined}>
        {(block) => (
          <ThinkingBlock
            text={block().text}
            live={props.live}
            scope={props.scope}
            startedMs={block().started_ms}
            endedMs={block().ended_ms}
          />
        )}
      </Match>
      <Match when={props.block.type === "file_ref" ? props.block : undefined}>
        {(block) => (
          <FileChip
            path={block().path}
            range={block().range}
            mime={block().mime}
            attachment={block().attachment}
          />
        )}
      </Match>
      <Match when={props.block.type === "image" ? props.block : undefined}>
        {(block) => <ImageBlock block={block()} />}
      </Match>
      <Match when={props.block.type === "text" ? props.block : undefined}>
        {(block) =>
          props.plain ? (
            <div class="user-message-text whitespace-pre-wrap break-words">{block().text}</div>
          ) : (
            <Md class={props.tight ? "md-bubble" : ""} text={block().text} live={props.live} />
          )
        }
      </Match>
      <Match when={props.block.type === "subtask" ? props.block : undefined}>
        {(block) => <SubtaskBlock block={block()} />}
      </Match>
    </Switch>
  );
}

/** The task a subagent session opened with — what it was asked to do, by whom. */
function SubtaskBlock(props: { block: Extract<ContentBlock, { type: "subtask" }> }) {
  return (
    <div class="surface-card my-1 rounded-lg border border-border bg-card/60 px-3.5 py-3">
      <p class="flex items-center gap-2 text-2xs font-medium text-muted-foreground">
        <span class="grid size-6 shrink-0 place-items-center rounded-md border border-event-tool/10 bg-event-tool/10 text-event-tool">
          <Icon name="fork" class="size-3" />
        </span>
        <span class="min-w-0 break-words">
          {props.block.agent
            ? t("message.subtask.named", { agent: props.block.agent })
            : t("message.subtask")}
          {props.block.description ? ` · ${props.block.description}` : ""}
        </span>
      </p>
      <p class="mt-2 whitespace-pre-wrap text-sm leading-6">{props.block.prompt}</p>
    </div>
  );
}

/**
 * A thought with nothing in it draws nothing.
 *
 * A backend can hold a thought open before it has written a word, and it can
 * describe one thought twice — the row that arrives empty is not a second
 * thought, and a row that says nothing is a row the reader has to read past.
 * An empty thought is never the live one either: the block it follows has
 * finished, and painting that finished row as still thinking would be a lie.
 */
function blankThought(block: ContentBlock): boolean {
  return block.type === "thinking" && block.text.trim() === "";
}

function firstVisibleBlock(blocks: readonly ContentBlock[]): ContentBlock | undefined {
  return blocks.find((block) => !blankThought(block));
}

function lastVisibleBlock(blocks: readonly ContentBlock[]): ContentBlock | undefined {
  return blocks.findLast((block) => !blankThought(block));
}

export function BlockText(props: {
  blocks: ContentBlock[];
  tight?: boolean;
  live?: boolean;
  scope?: string;
  /** What the reader typed is shown as typed, never parsed as markdown. */
  plain?: boolean;
}) {
  /** the last block is drawn, so it may be the live one */
  const liveLast = () => {
    const last = props.blocks[props.blocks.length - 1];
    return last !== undefined && !blankThought(last);
  };
  return (
    <Index each={props.blocks}>
      {(block, index) => (
        <Show when={!blankThought(block())}>
          <TranscriptBlock
            block={block()}
            tight={props.tight}
            plain={props.plain}
            live={props.live === true && liveLast() && index === props.blocks.length - 1}
            scope={props.scope === undefined ? undefined : `${props.scope}:${index}`}
          />
        </Show>
      )}
    </Index>
  );
}

/**
 * A note that stands apart from the message flow — "generation stopped",
 * "context compacted". A rule on both sides rather than the pill and the
 * bare centred line it replaces: one shape for every thing that is a seam
 * in the transcript rather than part of what was said.
 */
function TranscriptDivider(props: { icon?: Name; children: JSX.Element }) {
  return (
    <div role="status" class="flex items-center gap-2.5 py-1 text-2xs text-muted-foreground">
      <span class="h-px flex-1 bg-border" />
      <Show when={props.icon}>
        {(name) => <Icon name={name()} class="size-3 shrink-0" />}
      </Show>
      {props.children}
      <span class="h-px flex-1 bg-border" />
    </div>
  );
}

/**
 * A shell call reads as the terminal it ran in: the command echoed on a `$`
 * line and the output beneath it, in one well. The row may truncate, so the
 * well always keeps the complete command available.
 */
function ShellWell(props: {
  command?: string;
  running: boolean;
  output?: string;
  emptyNote?: string;
  danger: boolean;
}) {
  return (
    <Show when={props.command || props.output || props.running || props.emptyNote}>
      <div class={cn(
        "surface-card overflow-hidden rounded-lg border",
        props.danger ? "border-destructive/25 bg-destructive/6" : "border-border bg-code-surface",
      )}>
        <Show when={props.command}>
          <p class="whitespace-pre-wrap break-words bg-code-header px-3 py-2 font-mono text-xs leading-5 text-foreground/90">
            <span class="mr-2 select-none text-syntax-string">$</span>
            <CodeTokens source={props.command!} label="sh" />
          </p>
        </Show>
        <Show when={props.output}>
          <div data-shell-output="" class={props.command ? "border-t border-border" : undefined}>
            <Code source={props.output!} shell elevated={false} maxHeight="max-h-72" class="rounded-none border-0 bg-transparent px-3 py-2 text-xs" />
          </div>
        </Show>
        <Show when={!props.output && props.running}>
          <PendingDots />
        </Show>
        <Show when={!props.output && !props.running && props.emptyNote}>
          <div class={props.command ? "border-t border-border" : undefined}>
            <p class="px-3 py-2 font-mono text-2xs text-muted-foreground">{props.emptyNote}</p>
          </div>
        </Show>
      </div>
    </Show>
  );
}

function diffLineClass(line: string): string {
  if (line.startsWith("+") && !line.startsWith("+++")) return "bg-diff-add-bg text-diff-add-fg";
  if (line.startsWith("-") && !line.startsWith("---")) return "bg-diff-del-bg text-diff-del-fg";
  if (line.startsWith("@@")) return "text-syntax-keyword";
  return "text-muted-foreground";
}

/**
 * Tool output. The `break-all` here was doing damage, not wrapping: a long
 * unbroken token would break mid-word and leave fragments like `r|ecognized`
 * stacked down the card. Normal wrapping plus `break-words` breaks only where
 * the line actually overflows, and only at the last chance to do so.
 */
function OutputWell(props: { text: string; kind: ToolKind; danger?: boolean }) {
  const clean = () => stripAnsi(props.text);
  const diff = () => props.kind === "edit" && isDiff(clean());
  return (
    <Show
      when={diff()}
      fallback={<Code source={clean()} maxHeight="max-h-72" class="px-3.5 text-xs" danger={props.danger} />}
    >
      <pre class="surface-card max-h-72 overflow-auto rounded-lg border border-border bg-code-surface py-2.5 font-mono text-xs leading-5">
        <For each={clean().split("\n")}>
          {(line) => <span class={`block whitespace-pre-wrap break-words px-3 ${diffLineClass(line)}`}>{line || " "}</span>}
        </For>
      </pre>
    </Show>
  );
}

type ChildSession = { title: string; status: string; busy?: boolean };

function toolSucceeded(call: ToolCallView) {
  return call.status === "ok" && call.permission?.decision !== "deny";
}

function childNeedsAttention(child?: ChildSession) {
  return child?.busy === true || child?.status === "error";
}

function ToolCallCard(props: {
  call: ToolCallView;
  /** The session is running, so a `pending` call is work in progress. Without
   *  it `pending` is an orphaned state — the app died mid-call — and reads as
   *  unfinished rather than running. */
  live?: boolean;
  childOf?: (id: string) => ChildSession | undefined;
  onOpenChild?: (id: string) => void;
}) {
  const headline = createMemo(() => toolHeadline(props.call));
  const subcalls = () => props.call.subcalls ?? [];
  const child = () => {
    const id = props.call.child_session_id;
    return id ? props.childOf?.(id) : undefined;
  };
  const title = () => child()?.title || headline().title;
  const fileParts = createMemo(() => {
    const { kind, title: path } = headline();
    if ((kind !== "read" && kind !== "edit") || child()?.title) return;
    const cut = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1;
    if (cut && cut < path.length) return { directory: path.slice(0, cut), name: path.slice(cut) };
  });
  const childBusy = () => child()?.busy === true;
  const childError = () => child()?.status === "error";
  const answers = createMemo(() => questionAnswers(props.call));
  const answerTitle = () =>
    (answers() ?? [])
      .map(
        (a) =>
          `${a.question}: ${
            a.choices.length ? a.choices.map((c) => c.label).join(", ") : t("question.unanswered")
          }`,
      )
      .join("\n");
  // Same gate the well uses: only an edit whose output parses as a diff earns
  // a change count. `ls -l` rows start with `-` too — counting them painted a
  // fake "+0 −24" on a plain directory listing.
  const stat = () => {
    const out = props.call.output;
    return out && headline().kind === "edit" && isDiff(stripAnsi(out)) ? diffStat(out) : undefined;
  };
  const denied = () => props.call.permission?.decision === "deny" || props.call.status === "error";
  // The row keeps one line and truncates; the well is where the full command
  // belongs, echoing what the shell actually ran.
  const command = () => {
    if (headline().kind !== "shell") return undefined;
    const direct = props.call.input?.command ?? props.call.input?.cmd;
    const c =
      typeof direct === "string"
        ? direct
        : props.call.tool === "execute" && typeof props.call.input?.code === "string"
          ? props.call.input.code
          : undefined;
    return typeof c === "string" ? c : undefined;
  };
  // Terminal tools answer with a JSON envelope; the well wants the PTY text
  // and the keystrokes inside it, not the wrapper.
  const terminal = createMemo(() => terminalResult(props.call));
  /** A pending call is only "running" while the session is. */
  const running = () => props.call.status === "pending" && props.live === true;
  const awaitingPermission = () =>
    running() && props.call.permission !== undefined && !props.call.permission.decision;
  const disclosure = useDisclosure();
  const choice = () => `call:${props.call.call_id}`;
  const initialStatus = props.call.status;
  // Only a reader's click can start an exit. Live status changes still
  // settle immediately, without holding open a whole run of tool outputs.
  const [state, setOpen] = createSignal<boolean | "closing">(
    disclosure.get(choice()) ?? (running() || initialStatus === "error"),
  );
  const open = () => state() === true;
  const shellCommand = () => terminal()?.typed ?? command();
  const output = () => terminal()?.output ?? props.call.output;
  // Copy exactly the text shown in the well. A terminal can have a command
  // but no output yet, and question answers have their own presentation.
  const canCopy = () => open() && !answers() && !!(output() || shellCommand());
  const finishExit = (event: AnimationEvent) => {
    if (event.target === event.currentTarget && event.animationName === "expand-out" && state() === "closing") {
      setOpen(false);
    }
  };
  createEffect(
    on(
      () => props.call.status,
      // The deferred callback has no previous input on its first change.
      (status, prev = initialStatus) => {
        if (status === "error" || (status === "pending" && props.live)) setOpen(true);
        else if (prev === "pending" && status === "ok") {
          setOpen(false);
          // A row reopened while running must not pop back open on remount.
          if (disclosure.get(choice())) disclosure.set(choice(), false);
        }
        // A settled call has no progress to show; keeping it would leak a
        // number from a call that ended.
        if (status !== "pending") clearProgress(props.call.call_id);
      },
      // The first state is the signal's own: a choice the reader made, or the default.
      { defer: true },
    ),
  );
  /**
   * A running call says how long it has been running, not just that it is.
   * The ticker exists only while this row is pending — a settled call has a
   * latency and nothing to count — and it counts from the call's own `ts`,
   * so a slow open does not restart the clock. A call parked at a permission
   * prompt or waiting on a reader is waiting on a person, not running, so it
   * keeps the word instead of the number.
   */
  const [now, setNow] = createSignal(Date.now());
  createEffect(() => {
    if (!running() || awaitingPermission() || isInteractiveTool(props.call.tool)) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    onCleanup(() => clearInterval(id));
  });
  const elapsed = () => {
    if (!running() || awaitingPermission() || isInteractiveTool(props.call.tool)) return undefined;
    return fmtElapsed(props.call.ts ?? "", now());
  };
  const todos = () => todoItems(props.call.input);
  const status = () => toolStatusLabel(props.call, props.live === true);
  // A person saying yes marks the row; policy and auto approvals say nothing
  // new, and a deny already reads in the row's red.
  const userAllowed = () =>
    props.call.permission?.decision === "allow" && props.call.permission.by === "user";
  const permLabel = () =>
    props.call.permission?.decision || props.call.status === "pending"
      ? permissionLabel(props.call.permission)
      : undefined;
  const permission = () => props.call.permission;
  const permissionTone = () => {
    const p = permission();
    if (p?.decision === "deny") return "text-destructive";
    if (p && !p.decision) return "text-event-permission";
    return "text-muted-foreground";
  };
  /* One quiet line, not a card: a transcript can hold a dozen of these in a
     row, and giving each one a border and a fill turned the conversation into
     a stack of chrome. The hanging indent under the icon carries the expanded
     output the way a file tree carries its children. */
  return (
    <div class="-ml-2" data-call-id={props.call.call_id} ref={(el) => bindSearchReveal(el, () => setOpen(true))}>
      {/* The row is a disclosure and says so: a chevron, and `aria-expanded`.
          It used to carry a `显示输出` / `隐藏输出` tooltip as well, and a
          transcript holds dozens of these rows — every hover told the reader
          something the chevron already had. */}
      <div class="group/tool relative">
        <ListRow
          class={cn(
            "h-auto min-h-7 py-1 text-xs hover:bg-secondary/70 focus-visible:ring-inset",
            toolSucceeded(props.call) && !childNeedsAttention(child()) && "tool-settled",
          )}
          expanded={open()}
          onOpen={() => {
            const next = !open();
            disclosure.set(choice(), next);
            const animateExit = !next && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
            setOpen(animateExit ? "closing" : next);
          }}
        >
          <Icon
            name={toolIcon(props.call.tool, props.call.input)}
            class={`size-3.5 shrink-0 ${denied() ? "text-destructive" : "text-event-tool"}`}
          />
          <span class={`shrink-0 text-xs font-medium ${denied() ? "text-destructive" : "text-event-tool"}`}>
            {headline().verb}
          </span>
          {/* One line, always. Wrapping a long command was tried and is worse
              than the information it costs: the label and the stats stay
              vertically centred, so the second line reads as an orphan, and the
              row loses its shape. The tail of a long command is in the title. */}
          <Show
            when={answers()}
            fallback={
              <span class="tool-subject min-w-0 flex-1 truncate font-mono text-xs text-foreground/90" title={title()}>
                <Show when={fileParts()} fallback={title()}>
                  {(file) => (
                    <span class="flex">
                      {/* Let the directory give up its leading segments before clipping the filename. */}
                      <span dir="rtl" class="min-w-0 truncate opacity-75">
                        <bdi dir="ltr">{file().directory}</bdi>
                      </span>
                      <span class="max-w-full shrink-0 truncate">{file().name}</span>
                    </span>
                  )}
                </Show>
              </span>
            }
          >
            {(list) => (
              <>
                <span class="tool-subject min-w-0 max-w-[55%] truncate font-mono text-xs text-foreground/90" title={title()}>
                  {title()}
                </span>
                <span class="shrink-0 text-xs text-faint-foreground">→</span>
                <span class="min-w-0 flex-1 truncate text-xs text-foreground" title={answerTitle()}>
                  <Show
                    when={list()[0]?.choices.length}
                    fallback={<span class="text-muted-foreground">{t("question.unanswered")}</span>}
                  >
                    {list()[0]?.choices.map((c) => c.label).join(", ")}
                  </Show>
                  <Show when={list().length > 1}>
                    <span class="text-muted-foreground">
                      {" "}
                      {t("question.more", { n: list().length - 1 })}
                    </span>
                  </Show>
                </span>
              </>
            )}
          </Show>
          <Show when={stat()}>
            {(s) => (
              <span class="shrink-0 font-mono text-2xs tabular-nums">
                <span class="text-status-active">+{s().add}</span>{" "}
                {/* A zero deletion is not a deletion: painting it destructive
                    spent the reader's eye on a change that did not happen. */}
                <span class={s().del > 0 ? "text-destructive" : "text-muted-foreground"}>
                  −{s().del}
                </span>
              </span>
            )}
          </Show>
          <Show when={userAllowed()}>
            <Tip label={permLabel() ?? ""}>
              <Icon name="shield-check" class="size-3 shrink-0 text-muted-foreground" />
            </Tip>
          </Show>
          {/* A plugin tool can narrate itself while it runs. The row shows the
              latest message or percentage; with nothing said it looks exactly
              as it did before progress existed. */}
          <Show when={running() ? progressLabel(props.call.call_id) : undefined}>
            {(label) => (
              <span class="shrink-0 max-w-40 truncate text-2xs text-muted-foreground" title={label()}>
                {label()}
              </span>
            )}
          </Show>
          <Show when={elapsed()}>
            {(s) => (
              <Tip label={t("status.running")}>
                <span
                  class="shrink-0 font-mono text-2xs tabular-nums text-status-active"
                  aria-label={t("status.running")}
                >
                  <span class="mr-1 inline-block size-1.5 rounded-full bg-status-active align-middle" />
                  {s()}
                </span>
              </Tip>
            )}
          </Show>
          <Show when={!elapsed() && (status() || childBusy() || childError())}>
            <span
              class={`shrink-0 text-2xs ${
                childError() || status()?.tone === "danger"
                  ? "text-destructive"
                  : status()?.tone === "permission"
                    ? "text-event-permission"
                    : childBusy() || status()?.tone === "live"
                      ? "text-status-active"
                      : "text-muted-foreground"
              }`}
            >
              <Show when={(running() && !awaitingPermission()) || childBusy()}>
                <span class="mr-1 inline-block size-1.5 rounded-full bg-status-active align-middle" />
              </Show>
              {status()?.text}
            </span>
          </Show>
          {/* Interactive tools wait on the reader, so their latency is a
              person's pause, not a runtime — there is nothing to report. */}
          <Show when={!status() && !isInteractiveTool(props.call.tool) && rowLatency(props.call.latency_ms)}>
            {(latency) => (
              <span class="shrink-0 font-mono text-2xs text-faint-foreground tabular-nums @max-[560px]/session:hidden">{latency()}</span>
            )}
          </Show>
          <Show when={props.call.child_session_id}>
            {(id) => (
              <Button
                type="button"
                variant="quiet"
                size="sm"
                class="h-auto shrink-0 px-0"
                data-row-menu=""
                onClick={(e) => {
                  e.stopPropagation();
                  props.onOpenChild?.(id());
                }}
                onKeyDown={(e) => e.stopPropagation()}
              >
                {t("session.child.open")}
              </Button>
            )}
          </Show>
          <span
            class={cn("inline-flex shrink-0 text-muted-foreground transition-transform", canCopy() && "ml-7")}
            style={{ transform: open() ? "none" : "rotate(-90deg)" }}
          >
            <Icon name="chevron" class="size-3" />
          </span>
        </ListRow>
        <Show when={canCopy()}>
          <div class="tool-copy pointer-events-none absolute right-7 top-1/2 flex -translate-y-1/2 opacity-0 transition-opacity group-hover/tool:pointer-events-auto group-hover/tool:opacity-100 group-focus-within/tool:pointer-events-auto group-focus-within/tool:opacity-100">
            <CopyButton
              iconLabel={output() ? t("tool.copyOutput") : t("tool.copyCommand")}
              text={stripAnsi(output() || shellCommand() || "")}
            />
          </div>
        </Show>
      </div>
      {/* A Code Mode call is one `execute` row, but its result names the tools
          the script actually called. Show them under the row so a browser
          click is visible as a browser click, not hidden in a JSON blob. */}
      <Show when={subcalls().length > 0}>
        <div class="ml-[22px] flex flex-wrap items-center gap-1 pb-1 pt-0.5" data-subcalls="">
          <span class="text-2xs text-muted-foreground">{t("tool.subcalls")}</span>
          <For each={subcalls()}>
            {(sub) => (
              <span
                class={`rounded bg-secondary px-1.5 py-0.5 font-mono text-2xs ${
                  sub.status === "error" ? "text-destructive" : "text-foreground/80"
                }`}
              >
                {sub.tool}
              </span>
            )}
          </For>
        </div>
      </Show>
      <Show when={state() !== false}>
        {/* Expanded content aligns under the row's text, past the icon and its
            gap — a box carries the boundary now, so no rail is needed. */}
        <div
          class={`${open() ? "expand-in" : "expand-out"} ml-[22px] space-y-2 pb-2`}
          data-tool-output=""
          inert={!open()}
          onAnimationEnd={finishExit}
          on:animationcancel={finishExit}
        >
          <Show when={headline().kind === "todo" && todos().length > 0}>
            <ul class="space-y-1">
              <For each={todos()}>
                {(item) => (
                  <li class="flex items-start gap-2 text-sm">
                    <span
                      class={`mt-1.5 size-1.5 shrink-0 rounded-full ${
                        item.status === "completed"
                          ? "bg-status-completed"
                          : item.status === "in_progress"
                            ? "bg-status-active"
                            : item.status === "cancelled"
                              ? "bg-muted-foreground/40"
                              : "bg-status-pending"
                      }`}
                    />
                    <span
                      class={
                        item.status === "completed" || item.status === "cancelled"
                          ? "text-muted-foreground line-through"
                          : ""
                      }
                    >
                      {item.content}
                    </span>
                  </li>
                )}
              </For>
            </ul>
          </Show>
          <Show
            when={headline().kind === "shell"}
            fallback={
              <Show
                when={answers()}
                fallback={
                  <Show
                    when={props.call.output}
                    fallback={
                      <Show when={running() && !awaitingPermission()}>
                        <PendingDots />
                      </Show>
                    }
                  >
                    <OutputWell text={props.call.output!} kind={headline().kind} danger={denied()} />
                  </Show>
                }
              >
                {(list) => (
                  <ul class="space-y-2.5">
                    <For each={list()}>
                      {(a) => (
                        <li class="break-words">
                          <p class="text-xs text-muted-foreground">{a.question}</p>
                          <Show
                            when={a.choices.length > 0}
                            fallback={
                              <p class="mt-1 text-sm text-faint-foreground">{t("question.unanswered")}</p>
                            }
                          >
                            <ul class="mt-1 space-y-0.5">
                              <For each={a.choices}>
                                {(c) => (
                                  <li class="flex items-start gap-1.5 text-sm">
                                    <Icon name="check" class="mt-1 size-3.5 shrink-0 text-status-completed" />
                                    <span class="min-w-0">
                                      <span class="text-foreground">{c.label}</span>
                                      <Show when={c.description}>
                                        <span class="ml-1.5 text-xs text-muted-foreground">{c.description}</span>
                                      </Show>
                                    </span>
                                  </li>
                                )}
                              </For>
                            </ul>
                          </Show>
                        </li>
                      )}
                    </For>
                  </ul>
                )}
              </Show>
            }
          >
            <ShellWell
              command={shellCommand()}
              output={output()}
              danger={denied()}
              running={running() && !awaitingPermission()}
              emptyNote={terminal() ? t("tool.terminal.noOutput") : undefined}
            />
          </Show>
          {/* What the tool produced besides its text output — a screenshot,
              a generated file, a fetched page. */}
          <Show when={props.call.attachments?.length}>
            <div class="mt-2 border-t border-border/60 pt-2">
              {/* The message menu wraps messages, and a tool card is not one —
                  so a screenshot had no right-click actions at all, and the
                  global handler that suppresses the webview menu left it
                  doing nothing. `ImageContextMenu` gives every picture the
                  same three actions wherever it is drawn. */}
              <ImageContextMenu>
                <BlockText
                  blocks={props.call.attachments!}
                  scope={`${props.call.call_id}:att`}
                />
              </ImageContextMenu>
            </div>
          </Show>
          {/* The provenance is a footer, not a subtitle: what the tool did is
              the content, and who allowed it is what a reader checks after
              reading the result. No rule line of its own — the well above
              already draws a border, and a second one a few pixels below it
              reads as chrome. The reason stays a separate quiet token rather
              than being dashed onto the sentence: `default` is the policy's
              fallback, not a rule named default. */}
          <Show when={permissionVerdict(permission())}>
            {(verdict) => (
              <div class={cn("flex min-w-0 items-center gap-1.5 text-2xs", permissionTone())}>
                <Icon
                  name={permission()?.decision === "allow" ? "shield-check" : "shield"}
                  class="size-3 shrink-0"
                />
                <span class="shrink-0">{verdict()}</span>
                <Show when={permissionReason(permission())}>
                  {(reason) => (
                    <span class="min-w-0 truncate text-faint-foreground" title={reason()}>
                      · {reason()}
                    </span>
                  )}
                </Show>
              </div>
            )}
          </Show>
        </div>
      </Show>
    </div>
  );
}

function ReplyErrorCard(props: {
  text: string;
  onOpenModelSettings?: () => void;
  onCompact?: () => void;
  onContinue?: () => void;
  continueDisabled?: () => boolean;
}) {
  const kind = () => classifyReplyError(props.text);
  const headline = () =>
    t(
      kind() === "auth"
        ? "message.replyError.auth"
        : kind() === "rate_limit"
          ? "message.replyError.rate_limit"
          : kind() === "context"
            ? "message.replyError.context"
            : kind() === "network"
              ? "message.replyError.network"
              : "message.replyError.other",
    );
  const continueBlocked = () => props.continueDisabled?.() === true;
  const continuing = () => kind() === "rate_limit" || kind() === "network" || kind() === "other";
  const hasAction = () =>
    Boolean(
      (kind() === "auth" && props.onOpenModelSettings) ||
        (kind() === "context" && props.onCompact) ||
        (continuing() && props.onContinue),
    );
  return (
    <div
      role="alert"
      class="surface-card mt-1 flex items-start gap-1.5 rounded-lg border border-destructive/25 bg-destructive/6 px-3.5 py-2.5 text-xs text-destructive"
    >
      <span class="flex h-[1lh] shrink-0 items-center">
        <Icon name="alert" class="size-3" />
      </span>
      <div class="min-w-0 flex-1">
        <p>{headline()}</p>
        <Show when={hasAction()}>
          <div class="mt-2 flex flex-wrap items-center gap-1.5">
            {kind() === "auth" && props.onOpenModelSettings ? (
              <Button type="button" size="xs" variant="outline" onClick={props.onOpenModelSettings}>
                {t("message.replyError.openModelSettings")}
              </Button>
            ) : null}
            {kind() === "context" && props.onCompact ? (
              <Button type="button" size="xs" variant="outline" onClick={props.onCompact}>
                {t("message.replyError.compactContext")}
              </Button>
            ) : null}
            {continuing() && props.onContinue ? (
              <Tip label={t("message.replyError.draftBusy")} disabled={!continueBlocked()}>
                <span class="inline-flex">
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={continueBlocked()}
                    onClick={props.onContinue}
                  >
                    {t("message.replyError.continue")}
                  </Button>
                </span>
              </Tip>
            ) : null}
          </div>
        </Show>
        <TechnicalDetails text={props.text} />
      </div>
    </div>
  );
}

type FlowRow = GroupedRow;

/**
 * What a run is, for the reader.
 *
 * A run's place in the list is not its identity: while a turn streams its calls
 * arrive unattributed and draw as one run at the end, and the moment a call is
 * attributed to an earlier message that run is somewhere else entirely. Keyed
 * by its position, the reader's open panel stayed behind with the position and
 * the run was rebuilt closed (measured: 9 of 14 frames).
 *
 * The first call belongs to the run wherever it lands, so it names the run.
 * Prefixed, so a run's id can never read as a message's.
 */
function runKey(calls: readonly ToolCallView[]): string {
  return `run:${calls[0]?.call_id ?? "empty"}`;
}

/** The object the caller asked for with json_schema, drawn as the answer. */
function StructuredAnswer(props: { value: unknown }) {
  return <Code source={JSON.stringify(props.value, null, 2)} class="my-2" />;
}

/**
 * One assistant message and its action footer. Props stay reactive — the row's
 * partial flag and error arrive later than first render, so everything reads
 * the message through the accessor instead of a frozen local.
 */
function AssistantMessage(props: {
  turnId: string;
  index: number;
  message: AssistantMessageData;
  /** Whether the copy/fork row keeps its space under this message. Only the
   *  turn's closing row carries one — between a paragraph and the tools it
   *  called, a reserved-but-hidden action row reads as a hole in the text.
   *  The actions stay reachable through the right-click menu regardless. */
  footer?: boolean;
  live?: () => boolean;
  /** The turn is parked on a child session; its provisional close is not an end. */
  waiting?: () => boolean;
  /** This message is the last one the session has written so far. */
  tail?: () => boolean;
  /** The session itself has ended, so a cut reply is final. */
  ended?: () => boolean;
  /** The row directly before this message is thinking or tool activity. */
  afterActivity?: () => boolean;
  onFork?: (messageId: string) => void;
  onOpenModelSettings?: () => void;
  onCompact?: () => void;
  onContinue?: () => void;
  continueDisabled?: () => boolean;
}) {
  const met = () => goalMetReply(props.message.content);
  const text = () => (met() ? t("goal.met_reply") : messageText(props.message.content));
  const notice = () => assistantNotice(props.message.error);
  const truncated = () => isLengthStop(props.message.stop_reason);
  // A cut-off mark is provisional until two things have passed: the session
  // being live (the real completed final may still be in flight), and a beat
  // after idle for that final to replace the provisional close. Showing it
  // before then is a warning that appears and vanishes.
  const [cutOff, setCutOff] = createSignal(false);
  const confirmInterruption = createDebouncer(1500);
  /**
   * A cut-off mark needs evidence, not suspicion.
   *
   * The adapter's interrupted final is provisional while the turn is still the
   * last thing written: the same message may be completed a moment later and
   * replace it. The notice used to appear on that suspicion alone and vanish
   * when the work continued — a warning about an end that never happened. Only
   * an ended session, or a message something else has already followed, makes
   * the cut final.
   */
  const noticeKind = () =>
    interruptionNotice(props.message, {
      live: props.live?.() === true,
      waiting: props.waiting?.() === true,
      ended: props.ended?.() === true,
      tail: props.tail?.() === true,
    });
  createEffect(() => {
    if (noticeKind() === "none") {
      confirmInterruption.cancel();
      setCutOff(false);
      return;
    }
    confirmInterruption.schedule(() => setCutOff(true));
  });
  onCleanup(() => confirmInterruption.cancel());
  const empty = () => silentEmptyReply(props.message);
  const startsWithProse = () => firstVisibleBlock(props.message.content)?.type === "text";
  const forkable = () => Boolean(props.onFork && props.message.msg_id);
  const hasFooter = () => !met() && text().trim() !== "";
  return (
    <Show
      when={
        hasMessageContent(props.message.content) ||
        notice() ||
        truncated() ||
        cutOff() ||
        empty() ||
        props.message.structured !== undefined
      }
    >
      <MessageMenu
        text={text}
        onFork={forkable() ? () => props.onFork!(props.message.msg_id!) : undefined}
      >
      {/* `py-0.5` carries the beat between this paragraph and the tool row that
          follows it: `space-y-1` margins cannot reach through MessageMenu's
          `display:contents` wrapper, so the gap lives on the row itself. */}
      <div
        class="transcript-message py-0.5"
        data-message-role="assistant"
        data-message-index={props.index}
        data-after-activity={props.afterActivity?.() ? "" : undefined}
        data-starts-with-prose={startsWithProse() ? "" : undefined}
      >
        <div class="relative">
          {/* The compaction summary arrives as an ordinary assistant message —
             the label is what keeps "everything before this was summarised"
             from reading as just another reply. */}
          <Show when={props.message.summary === true}>
            <p class="mb-1 flex items-center gap-1.5 text-2xs text-muted-foreground">
              <Icon name="compact" class="size-3 shrink-0" />
              {t("message.summary_label")}
            </p>
          </Show>
          <Show
            when={met()}
            fallback={
              <BlockText
                blocks={props.message.content}
                live={props.message.partial}
                scope={props.message.msg_id ?? `${props.turnId}:m${props.index}`}
              />
            }
          >
            <TranscriptDivider icon="check">{t("goal.met_reply")}</TranscriptDivider>
          </Show>
          {/* The caller asked for json_schema — this object IS the answer, and
              the text beside it is usually preamble. */}
          <Show when={props.message.structured !== undefined}>
            <StructuredAnswer value={props.message.structured} />
          </Show>
          <Show when={truncated()}>
            <p role="status" class="mt-2 flex items-start gap-1.5 text-xs text-event-permission">
              <span class="flex h-[1lh] shrink-0 items-center">
                <Icon name="alert" class="size-3" />
              </span>
              <span>{t("message.truncated")}</span>
            </p>
          </Show>
          <Show when={cutOff()}>
            <p role="status" class="mt-2 flex items-start gap-1.5 text-xs text-event-permission">
              <span class="flex h-[1lh] shrink-0 items-center">
                <Icon name="alert" class="size-3" />
              </span>
              <span>{noticeKind() === "stopped" ? t("message.stopped") : t("message.interrupted")}</span>
            </p>
          </Show>
          <Show when={empty()}>
            <p role="status" class="mt-2 flex items-start gap-1.5 text-xs text-event-permission">
              <span class="flex h-[1lh] shrink-0 items-center">
                <Icon name="alert" class="size-3" />
              </span>
              <span>{t("message.empty")}</span>
            </p>
          </Show>
          <Show when={notice()?.kind === "stopped" ? notice() : undefined}>
            {(n) => (
              <div class="mt-2">
                <TranscriptDivider icon="stop">{n().text}</TranscriptDivider>
              </div>
            )}
          </Show>
          <Show when={notice()?.kind === "error" ? notice() : undefined}>
            {(n) => {
              const actionable = () => props.tail?.() === true && props.live?.() !== true;
              return (
                <ReplyErrorCard
                  text={n().text}
                  onOpenModelSettings={actionable() ? props.onOpenModelSettings : undefined}
                  onCompact={actionable() ? props.onCompact : undefined}
                  onContinue={actionable() ? props.onContinue : undefined}
                  continueDisabled={props.continueDisabled}
                />
              );
            }}
          </Show>
        </div>
        <Show when={props.footer && hasFooter()}>
          <MessageActions
            text={text()}
            align="start"
            details={props.message}
            disabled={props.message.partial === true}
            time={props.message.ts}
            persistent
            onFork={forkable() ? () => props.onFork!(props.message.msg_id!) : undefined}
          />
        </Show>
      </div>
      </MessageMenu>
    </Show>
  );
}

/**
 * A settled run of calls folds behind one line once it outweighs the text it
 * serves — four compact rows already cost more reading than the paragraph
 * around them. A run that is still moving or ended in failure stays expanded:
 * pending is live state and an error is the thing the reader came looking
 * for. Expanded calls hang under the header's icon, same rail the output
 * inside one call uses.
 */
function ToolRun(props: {
  /** Stable identity of this run, so the reader's choice outlives the row. */
  runId?: string;
  calls: ToolCallView[];
  /** This group is the last visible row of the turn and can still grow. */
  tail: boolean;
  /** The session is running — a `pending` call is live work, not an orphan. */
  live?: boolean;
  childOf?: (id: string) => ChildSession | undefined;
  onOpenChild?: (id: string) => void;
}) {
  // Whether this run has outgrown the text it serves. A count, not a state: it
  // only ever grows, so the header is mounted once and stays put.
  //
  // It used to also require every call to be settled, and that is what made the
  // wrench rows strobe — a call arriving pending took the header away and the
  // call finishing put it back, once per call. Measured on a run of four: five
  // distinct header buttons and four disappearances.
  const many = () => props.calls.length > 3;
  const settled = () => props.calls.every(toolSucceeded);
  const quiet = () => settled() && !props.calls.some(
    (call) => call.child_session_id && childNeedsAttention(props.childOf?.(call.child_session_id)),
  );
  // A pause between calls should not close and reopen the active group.
  // Once the writer moves on, fold successful runs unless the reader chose.
  const disclosure = useDisclosure();
  const [chosen, setChosen] = createSignal(props.runId === undefined ? undefined : disclosure.get(props.runId));
  const open = () => !many() || (chosen() ?? (!settled() || (props.live === true && props.tail)));
  const toggle = () => {
    const next = !open();
    if (props.runId !== undefined) disclosure.set(props.runId, next);
    setChosen(next);
  };
  // A run animates only while a call is still `pending` AND the session is
  // live — `pending` alone is just "no result yet", which an orphaned call
  // keeps saying forever.
  const live = () => props.live === true && props.calls.some((c) => c.status === "pending");
  // The dim-in marks a run that started working — once. Latching it off the
  // first time the run falls quiet is what keeps a run that goes pending,
  // settled, pending… from replaying the animation on every call.
  const [watching, setWatching] = createSignal(live());
  createEffect(() => {
    if (!live()) setWatching(false);
  });
  const showLive = () => watching() && live();
  // The next paragraph can stream for minutes after these calls finished.
  const label = createMemo(() => {
    if (!many()) return;
    return quiet() ? toolRunSummary(props.calls) : tn("transcript.toolRun", props.calls.length);
  });
  return (
    <div
      class={`space-y-1 ${showLive() ? "tool-live-in" : ""}`}
      data-run-first={props.calls[0]?.call_id}
      ref={(el) => bindSearchReveal(el, () => setChosen(true))}
    >
      <Show when={many()}>
        <RowButton
          class={cn("-ml-2 text-xs focus-visible:ring-inset", quiet() && "tool-settled")}
          aria-expanded={open()}
          onClick={toggle}
        >
          <Icon name="wrench" class="size-3.5 shrink-0 text-event-tool" />
          <span class="min-w-0 truncate text-xs font-medium text-event-tool" title={label()}>
            {label()}
          </span>
          <span
            class="ml-auto inline-flex shrink-0 text-muted-foreground transition-transform"
            style={{ transform: open() ? "none" : "rotate(-90deg)" }}
          >
            <Icon name="chevron" class="size-3" />
          </span>
        </RowButton>
      </Show>
      <Show when={open()}>
        <div class={`expand-in ${many() ? "ml-[22px] " : ""}space-y-1`}>
          {/*
           * `<Index>`, not `<For>`. A run is built while it works — calls arrive
           * one at a time — and `<For>` maps by identity, so it tore down and
           * rebuilt every card each time the array changed. That reset each
           * card's internal state, and it would have replayed their entrance on
           * every arrival, which is a strobe rather than a transition.
           * `<Index>` maps by position: a new call adds one node and the rest
           * are left alone.
           */}
          <Index each={props.calls}>
            {(call) => (
              <ToolCallCard
                call={call()}
                live={props.live}
                childOf={props.childOf}
                onOpenChild={props.onOpenChild}
              />
            )}
          </Index>
        </div>
      </Show>
    </div>
  );
}

function ActivityEntryRow(props: {
  turnId: string;
  entry: ActivityRow["entries"][number];
  live?: boolean;
  childOf?: (id: string) => ChildSession | undefined;
  onOpenChild?: (id: string) => void;
}) {
  const thinking = () => (props.entry.type === "thinking" ? (props.entry as ThinkingEntry) : undefined);
  const call = () => (props.entry.type === "call" ? (props.entry as CallEntry) : undefined);
  const thinkingLive = (entry: ThinkingEntry) => {
    const last = entry.message.content.findLastIndex((block) => !blankThought(block));
    return entry.message.partial === true && entry.blockIndex === last;
  };
  return (
    <>
      <Show when={thinking()}>
        {(entry) => (
          // Search still addresses the assistant message this thought came
          // from, and the quiet step keeps the same message-row padding it
          // had before it joined the run.
          <div class="transcript-message py-0.5" data-message-index={entry().msgIndex}>
            <div class="relative">
              <ThinkingBlock
                text={entry().block.text}
                live={thinkingLive(entry())}
                scope={`${entry().message.msg_id ?? `${props.turnId}:m${entry().msgIndex}`}:${entry().blockIndex}`}
                startedMs={entry().block.started_ms}
                endedMs={entry().block.ended_ms}
              />
            </div>
          </div>
        )}
      </Show>
      <Show when={call()}>
        {(entry) => (
          <ToolCallCard
            call={entry().call}
            live={props.live}
            childOf={props.childOf}
            onOpenChild={props.onOpenChild}
          />
        )}
      </Show>
    </>
  );
}

/**
 * One contiguous run of quiet assistant steps in a completed turn.
 *
 * The open content is deliberately the same content those steps used to draw:
 * one ThinkingBlock per thought, with the same disclosure scope, and one
 * ToolCallCard per call. Only the container is new. Once the run is long
 * enough to cost more than it explains, a settled one reads as its summary
 * line; a failure or a live tail stays open for the same reason a tool run
 * does.
 */
function ActivityRun(props: {
  /** Stable identity of this run, so the reader's choice outlives the row. */
  runId?: string;
  turnId: string;
  entries: ActivityRow["entries"];
  calls: ToolCallView[];
  messageIndexes: number[];
  runKeys: string[];
  /** This group is the last visible row of the turn and can still grow. */
  tail: boolean;
  /** The session is running — a `pending` call is live work, not an orphan. */
  live?: boolean;
  childOf?: (id: string) => ChildSession | undefined;
  onOpenChild?: (id: string) => void;
}) {
  const many = () => props.entries.length > 3;
  const settled = () => props.calls.every(toolSucceeded);
  const quiet = () => settled() && !props.calls.some(
    (call) => call.child_session_id && childNeedsAttention(props.childOf?.(call.child_session_id)),
  );
  const disclosure = useDisclosure();
  const [chosen, setChosen] = createSignal(props.runId === undefined ? undefined : disclosure.get(props.runId));
  const open = () => !many() || (chosen() ?? (!quiet() || (props.live === true && props.tail)));
  const toggle = () => {
    const next = !open();
    if (props.runId !== undefined) disclosure.set(props.runId, next);
    setChosen(next);
  };
  const live = () => props.live === true && props.calls.some((c) => c.status === "pending");
  const [watching, setWatching] = createSignal(live());
  createEffect(() => {
    if (!live()) setWatching(false);
  });
  const showLive = () => watching() && live();
  const thoughts = () => props.entries.reduce((n, entry) => n + (entry.type === "thinking" ? 1 : 0), 0);
  const label = createMemo(() => {
    if (!many()) return;
    if (props.calls.length > 0) return toolRunSummary(props.calls);
    return tn("transcript.thoughtRun", thoughts());
  });
  const pureThought = () => props.calls.length === 0;
  return (
    <div
      class={`space-y-1 ${showLive() ? "tool-live-in" : ""}`}
      data-run-first={props.calls[0]?.call_id}
      data-run-keys={props.runKeys.length ? props.runKeys.join(",") : undefined}
      data-run-messages={props.messageIndexes.join(",")}
      ref={(el) => bindSearchReveal(el, () => setChosen(true))}
    >
      <Show when={many()}>
        <RowButton
          class={cn("-ml-2 text-xs focus-visible:ring-inset", quiet() && "tool-settled")}
          aria-expanded={open()}
          onClick={toggle}
        >
          <Icon
            name={pureThought() ? "brain" : "wrench"}
            class={`size-3.5 shrink-0 ${pureThought() ? "text-muted-foreground" : "text-event-tool"}`}
          />
          <span
            class={`min-w-0 truncate text-xs font-medium ${pureThought() ? "text-muted-foreground" : "text-event-tool"}`}
            title={label()}
          >
            {label()}
          </span>
          <span
            class="ml-auto inline-flex shrink-0 text-muted-foreground transition-transform"
            style={{ transform: open() ? "none" : "rotate(-90deg)" }}
          >
            <Icon name="chevron" class="size-3" />
          </span>
        </RowButton>
      </Show>
      <Show when={open()}>
        <div class={`expand-in ${many() ? "ml-[22px] " : ""}space-y-1`}>
          {/* Position-keyed like ToolRun: a tail run can gain entries, but the
              entries already on screen keep their nodes and disclosure state. */}
          <Index each={props.entries}>
            {(entry) => (
              <ActivityEntryRow
                turnId={props.turnId}
                entry={entry()}
                live={props.live}
                childOf={props.childOf}
                onOpenChild={props.onOpenChild}
              />
            )}
          </Index>
        </div>
      </Show>
    </div>
  );
}

export function TurnBlock(props: {
  turn: Turn;
  /**
   * Which slice of the turn this block renders, when the turn is mounted in
   * segments. Absent means the whole turn, as before.
   */
  part?: TurnPart;
  /**
   * Whether this turn arrived while the reader was already in this session.
   * Anything built in one pass — opening a conversation, switching to one, or
   * scrolling a long one back into view — is not arriving, and must paint
   * still. See `entrance.ts`.
   */
  entering?: () => boolean;
  /**
   * What the agent is doing while nothing moves, when the reader asked to be
   * told. Drawn once, at the tail of the transcript — the place the next thing
   * would have appeared.
   */
  runStatus?: () => RunStatus | undefined;
  /**
   * The agent has been told about this message and has not reached it yet.
   * The message is in the session; it is answered at the next loop boundary.
   */
  queued?: () => boolean;
  /** The session is running and this is its working turn, so `pending` calls
   *  in it are live work rather than orphans of a dead run. */
  live?: () => boolean;
  /** This turn is the last one the session has written. */
  tailTurn?: () => boolean;
  /** The session has ended, so its last reply will not continue. */
  ended?: () => boolean;
  childOf?: (id: string) => ChildSession | undefined;
  onOpenChild?: (id: string) => void;
  onEdit?: (turnId: string, text: string) => void;
  onRevert?: (turnId: string) => void;
  onFork?: (turnId: string) => void;
  onOpenModelSettings?: () => void;
  onCompact?: () => void;
  onContinue?: () => void;
  continueDisabled?: () => boolean;
  /**
   * What a queued message can still do: take it back, or take it back and
   * write it again.
   *
   * Both are the backend's own inbox, not this app's copy — the message is
   * already in the session. A queued message has no turn in the record to
   * revert or fork, so those two are withheld while it is only queued.
   */
  onEditQueued?: (turnId: string, text: string) => void;
  onCancelQueued?: (turnId: string) => void;
  /**
   * Focus moved, the row did not. A static `onEdit` is captured when the row
   * mounts, so a pane that becomes focused would keep a read-only menu until
   * its rows happened to remount. Read at render time instead.
   */
  actions?: () => {
    onEdit?: (turnId: string, text: string) => void;
    onRevert?: (turnId: string) => void;
    onFork?: (turnId: string) => void;
    onEditQueued?: (turnId: string, text: string) => void;
    onCancelQueued?: (turnId: string) => void;
    onOpenModelSettings?: () => void;
    onCompact?: () => void;
    onContinue?: () => void;
    continueDisabled?: () => boolean;
  };
}) {
  /**
   * One stream: the assistant writes, calls a tool, reads the result, writes
   * again — and the reader should see that, not a wall of prose followed by a
   * pile of cards. `order` only counts within one assistant message and a turn
   * can hold several, so a call is placed by the message that made it and then
   * by its ordinal inside that message. A call the backend never attributed
   * stays at the end, which is the honest place for one of unknown origin.
   */
  const firstPart = () => props.part === undefined || props.part.part === 0;
  const lastPart = () => props.part === undefined || props.part.last;
  const gesture = () =>
    props.actions?.() ?? {
      onEdit: props.onEdit,
      onRevert: props.onRevert,
      onFork: props.onFork,
      onEditQueued: props.onEditQueued,
      onCancelQueued: props.onCancelQueued,
      onOpenModelSettings: props.onOpenModelSettings,
      onCompact: props.onCompact,
      onContinue: props.onContinue,
      continueDisabled: props.continueDisabled,
    };
  /**
   * What this turn's own message can do.
   *
   * Inbox gestures are only passed for a backend that can take a message
   * back out of the queue. That message is not in the record yet, so
   * revert and fork have nothing to act on, and edit means withdraw it
   * and write it again. A queued message on a backend without an inbox
   * is already in the record — the prompt and its parts landed as
   * ordinary events — so edit, revert, and fork stay.
   */
  const queuedNow = () => props.queued?.() === true;
  const withdraw = () =>
    queuedNow() &&
    (gesture().onCancelQueued !== undefined || gesture().onEditQueued !== undefined);
  const editAction = () => (withdraw() ? gesture().onEditQueued : gesture().onEdit);
  const revertAction = () => (withdraw() ? undefined : gesture().onRevert);
  const forkAction = () => (withdraw() ? undefined : gesture().onFork);
  const cancelAction = () => (withdraw() ? gesture().onCancelQueued : undefined);
  const mode = () => props.part?.mode ?? "plain";
  const flow = createMemo(() => {
    const msgs = props.turn.assistant;
    const from = props.part?.msgFrom ?? 0;
    const to = props.part?.msgTo ?? msgs.length;
    if (mode() === "grouped") return groupedFlow(props.turn, from, to);
    // Attribution is a property of the turn, not of a segment of it: a call's
    // msg_id names an absolute message index. It is built once per turn and
    // shared by the turn's segments, so each one emits only its own slice and
    // the loose calls land in the part that ends the turn.
    const { byMessage, loose } = attributionOf(props.turn);
    const rows: FlowRow[] = [];
    for (let i = from; i < to; i++) {
      rows.push({ kind: "message", id: `m${i}`, message: msgs[i]!, index: i });
      const mine = byMessage.get(i);
      if (mine?.length) rows.push({ kind: "tools", id: runKey(mine), calls: mine });
    }
    if (loose.length && lastPart()) rows.push({ kind: "tools", id: runKey(loose), calls: loose });
    return rows;
  });
  /** Parked on a child session: the reply is paused, not cut off. */
  const waitingChild = () => waitingOnChild(props.turn.tool_calls);
  const flowIds = createMemo<readonly string[]>((prev) => stableKeys(prev, flow().map((row) => row.id)));
  const byId = createMemo(() => new Map(flow().map((row) => [row.id, row] as const)));

  return (
    <div
      class={`${firstPart() && props.entering?.() ? "rise-in " : ""}space-y-1 ${props.part && props.part.part > 0 ? "pt-1 " : ""}${
        props.turn.reverted ? "opacity-50" : ""
      }`}
    >
      <Show when={firstPart() ? props.turn.user : undefined}>
        {(blocks) => {
          const scheduled = createMemo(() => splitScheduledPrompt(blocks()));
          const relayed = createMemo(() => splitRelayedPrompt(scheduled()?.blocks ?? blocks()));
          const content = () => relayed()?.blocks ?? scheduled()?.blocks ?? blocks();
          const text = () => messageText(content());
          return (
            <MessageMenu
              text={text}
              onEdit={editAction() ? () => editAction()!(props.turn.turn_id, text()) : undefined}
              onRevert={revertAction() ? () => revertAction()!(props.turn.turn_id) : undefined}
              onFork={forkAction() ? () => forkAction()!(props.turn.turn_id) : undefined}
              onCancel={cancelAction() ? () => cancelAction()!(props.turn.turn_id) : undefined}
            >
              <div class="transcript-message flex w-full flex-col items-end" data-message-role="user">
                <Show when={props.turn.reverted}>
                  <p class="text-2xs text-muted-foreground">{t("message.reverted")}</p>
                </Show>
                <div class="surface-card max-w-[min(85%,36rem)] rounded-xl border border-event-user/25 bg-event-user/10 px-3.5 py-2.5 text-foreground">
                  <Show when={scheduled()}>
                    {(prompt) => (
                      <p
                        class="mb-1 flex items-center gap-1.5 text-2xs text-muted-foreground"
                        data-message-source="scheduled"
                      >
                        <Icon name="clock" class="size-3 shrink-0" />
                        <span class="min-w-0 truncate" title={prompt().name}>
                          {t("plugin.schedule.name")} · {prompt().name}
                        </span>
                      </p>
                    )}
                  </Show>
                  <Show when={relayed()}>
                    {(prompt) => {
                      const title = () =>
                        displayTitle(props.childOf?.(prompt().source)?.title) ?? prompt().source;
                      return (
                        <p
                          class="mb-1 flex items-center gap-1.5 text-2xs text-muted-foreground"
                          data-message-source="relayed"
                        >
                          <Icon name="message" class="size-3 shrink-0" />
                          <a
                            href={`#/session/${encodeURIComponent(prompt().source)}`}
                            class="min-w-0 truncate rounded-sm underline-offset-2 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            title={prompt().source}
                          >
                            {t("message.relayed", { title: title() })}
                          </a>
                        </p>
                      );
                    }}
                  </Show>
                  <Show when={props.queued?.()}>
                    <Tip label={t("message.queued.tip")}>
                      <p
                        class="mb-1 flex items-center gap-1.5 text-2xs text-muted-foreground"
                        data-message-source="queued"
                      >
                        <Icon name="list" class="size-3 shrink-0" />
                        <span>{t("message.queued")}</span>
                      </p>
                    </Tip>
                  </Show>
                  <BlockText blocks={content()} tight plain />
                </div>
                <Show
                  when={
                    text().trim() !== "" ||
                    editAction() ||
                    revertAction() ||
                    forkAction() ||
                    cancelAction()
                  }
                >
                  <MessageActions
                    text={text()}
                    align="end"
                    onEdit={editAction() ? () => editAction()!(props.turn.turn_id, text()) : undefined}
                    onRevert={revertAction() ? () => revertAction()!(props.turn.turn_id) : undefined}
                    onFork={forkAction() ? () => forkAction()!(props.turn.turn_id) : undefined}
                    onCancel={cancelAction() ? () => cancelAction()!(props.turn.turn_id) : undefined}
                  />
                </Show>
              </div>
            </MessageMenu>
          );
        }}
      </Show>
      <For each={flowIds()}>
        {(id) => {
          // `For` drops a row in the same update that removed its id, and
          // whatever inside reads the row before then gets the last one it had.
          const row = createMemo<FlowRow>((prev) => byId().get(id) ?? prev!);
          // An id names one kind for life — `m${i}` a message, `run:` a tool
          // run, `act:` a quiet-step run — so the row picks its component once.
          if (row().kind === "message") {
            const message = () => row() as MessageRow;
            const afterActivity = createMemo(() => {
              const rows = flow();
              const at = rows.findIndex((entry) => entry.id === id);
              const prev = rows[at - 1];
              if (!prev) return false;
              if (prev.kind === "tools" || prev.kind === "activity") return true;
              return lastVisibleBlock(prev.message.content)?.type === "thinking";
            });
            return (
              <AssistantMessage
                turnId={props.turn.turn_id}
                index={message().index}
                message={message().message}
                afterActivity={afterActivity}
                footer={lastPart() && id === flowIds().at(-1)}
                live={props.live}
                waiting={waitingChild}
                tail={() => props.tailTurn?.() === true && lastPart() && message().index === props.turn.assistant.length - 1}
                ended={props.ended}
                onFork={props.onFork}
                onOpenModelSettings={gesture().onOpenModelSettings}
                onCompact={gesture().onCompact}
                onContinue={gesture().onContinue}
                continueDisabled={gesture().continueDisabled}
              />
            );
          }
          if (row().kind === "activity") {
            const run = () => row() as ActivityRow;
            return (
              <ActivityRun
                runId={`${props.turn.turn_id}:act:${run().firstIndex}`}
                turnId={props.turn.turn_id}
                entries={run().entries}
                calls={run().calls}
                messageIndexes={run().messageIndexes}
                runKeys={run().runKeys}
                tail={lastPart() && id === flowIds().at(-1)}
                live={props.live?.()}
                childOf={props.childOf}
                onOpenChild={props.onOpenChild}
              />
            );
          }
          const run = () => row() as ToolsRow;
          return (
            <ToolRun
              runId={`${props.turn.turn_id}:${id}`}
              calls={run().calls}
              tail={lastPart() && id === flowIds().at(-1)}
              live={props.live?.()}
              childOf={props.childOf}
              onOpenChild={props.onOpenChild}
            />
          );
        }}
      </For>
      <Show when={lastPart() && props.tailTurn?.() ? props.runStatus?.() : undefined}>
        {(status) => <RunStatusLine status={status} />}
      </Show>
      <Show when={lastPart() ? props.turn.compaction : undefined}>
        {(c) => (
          <TranscriptDivider icon="compact">
            {[
              t("message.compacted"),
              c().auto === true
                ? t("message.compacted.auto")
                : c().auto === false
                  ? t("message.compacted.manual")
                  : undefined,
              c().overflow === true ? t("message.compacted.overflow") : undefined,
            ]
              .filter((s): s is string => s !== undefined)
              .join(" · ")}
          </TranscriptDivider>
        )}
      </Show>
    </div>
  );
}
