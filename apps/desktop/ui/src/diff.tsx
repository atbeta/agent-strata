import { createSignal, For, onCleanup, Show, type JSX } from "solid-js";
import { openInEditor } from "./api";
import { copyText } from "./clipboard";
import { DiffView } from "@/components/ui/diff-view";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { TextFieldInput } from "@/components/ui/text-field";
import { FileTypeIcon } from "./file-icon";
import { Icon } from "./icons";
import { num, t } from "./i18n";
import { Tip } from "./tip";
import { joinWorkspacePath } from "./diff-model";

export type ChangeScope = "git" | "branch" | "session";

function baseName(path: string): string {
  return path.split(/[/\\]/).filter(Boolean).at(-1) || path;
}

/** Addition/deletion counts with zero sides omitted so +2 does not print a red −0. */
export function DiffStats(props: { additions: number; deletions: number; class?: string }) {
  return (
    <Show when={props.additions > 0 || props.deletions > 0}>
      <span class={`inline-flex shrink-0 items-center gap-1 font-mono text-2xs tabular-nums ${props.class ?? ""}`}>
        <Show when={props.additions > 0}>
          <span class="text-diff-add-fg">+{num(props.additions)}</span>
        </Show>
        <Show when={props.deletions > 0}>
          <span class="text-diff-del-fg">−{num(props.deletions)}</span>
        </Show>
      </span>
    </Show>
  );
}

/** Compact scope picker placed directly in the file-list column header. */
export function ChangeScopeMenu(props: {
  value: ChangeScope;
  defaultBranch?: string;
  onChange: (scope: ChangeScope) => void;
}) {
  const options = (): { id: ChangeScope; label: string; hint: string }[] => [
    { id: "git", label: t("review.git"), hint: t("changes.scope.git.hint") },
    ...(props.defaultBranch
      ? [
          {
            id: "branch" as const,
            label: t("review.branch", { branch: props.defaultBranch }),
            hint: t("changes.scope.branch.hint"),
          },
        ]
      : []),
    { id: "session", label: t("review.session"), hint: t("changes.scope.session.hint") },
  ];
  const currentLabel = () => options().find((opt) => opt.id === props.value)?.label ?? t("review.git");

  return (
    <DropdownMenu placement="bottom-start">
      <DropdownMenuTrigger
        variant="quiet"
        size="xs"
        class="h-6 max-w-full gap-1 px-1.5 text-xs font-medium text-foreground"
        aria-label={t("changes.scope")}
      >
        <span class="min-w-0 truncate">{currentLabel()}</span>
        <Icon name="chevron" class="size-3 shrink-0 text-muted-foreground" />
      </DropdownMenuTrigger>
      <DropdownMenuContent class="min-w-52">
        <For each={options()}>
          {(opt) => (
            <DropdownMenuItem onSelect={() => props.onChange(opt.id)}>
              <div class="min-w-0 flex-1">
                <div class="truncate text-xs font-medium">{opt.label}</div>
                <div class="truncate text-2xs text-muted-foreground">{opt.hint}</div>
              </div>
              <Show when={props.value === opt.id}>
                <Icon name="check" class="size-3.5 shrink-0" />
              </Show>
            </DropdownMenuItem>
          )}
        </For>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * One change, shown as its own diff. A file changed several times reads as a
 * run of these in the order it happened, rather than one merged diff that would
 * claim to be a single edit the agent never made.
 */
export function DiffBlock(props: {
  patch: string;
  file?: string;
  wrap?: boolean;
  onCite?: (note: string) => void;
}) {
  return (
    // The bordered shell must never be a clipping box: with wrapping off a long
    // line is wider than the panel, and the ancestor scroller — `overflow-x-auto`
    // in the changes panel, `overflow-auto` in the permission card — is what
    // has to reach it. So the shell sizes to its content and only the inner box
    // (already that wide) keeps the row backgrounds inside the rounded corners.
    <div
      class={`rounded-md border border-border/50 bg-background ${
        props.wrap ? "w-full min-w-0" : "w-max min-w-full"
      }`}
    >
      <div class="overflow-hidden rounded-[inherit]">
        <DiffView
          patch={props.patch}
          file={props.file}
          layout="unified"
          wrap={props.wrap}
          onCite={props.onCite}
        />
      </div>
    </div>
  );
}

/** Column header + optional path filter shared by session and repo diff file lists. */
export function DiffListHeader(props: {
  totalFiles: number;
  shownFiles: number;
  additions: number;
  deletions: number;
  query: string;
  onQuery: (value: string) => void;
  scope?: JSX.Element;
  onRefresh?: () => void;
  refreshing?: boolean;
}) {
  return (
    <div class="shrink-0">
      <div class="flex h-8 items-center gap-1.5 border-b border-border/50 bg-muted/15 px-2 text-2xs text-muted-foreground tabular-nums">
        <Show
          when={props.scope}
          fallback={
            <span class="min-w-0 flex-1 truncate px-0.5">
              {props.query.trim()
                ? t("changes.summary.filtered", { shown: props.shownFiles, total: props.totalFiles })
                : t("changes.summary", { n: props.totalFiles })}
            </span>
          }
        >
          <div class="flex min-w-0 flex-1 items-center gap-1.5">
            {props.scope}
            <Show when={props.totalFiles > 0}>
              <span class="shrink-0 text-2xs text-muted-foreground">
                {props.query.trim() ? `${props.shownFiles}/${props.totalFiles}` : props.totalFiles}
              </span>
            </Show>
          </div>
        </Show>
        <DiffStats additions={props.additions} deletions={props.deletions} />
        <Show when={props.onRefresh}>
          <Tip label={t("review.refresh")}>
            <Button
              type="button"
              variant="icon"
              size="icon-2xs"
              class="shrink-0"
              aria-label={t("review.refresh")}
              disabled={props.refreshing}
              onClick={props.onRefresh}
            >
              <Icon
                name="refresh"
                class={`size-3 ${props.refreshing ? "animate-spin" : ""}`}
              />
            </Button>
          </Tip>
        </Show>
      </div>
      <Show when={props.totalFiles >= 4 || props.query.length > 0}>
        <div class="border-b border-border/40 px-2 py-1.5">
          <div class="relative flex items-center">
            <Icon
              name="search"
              class="pointer-events-none absolute left-2 size-3 text-muted-foreground/70"
            />
            <TextFieldInput
              type="search"
              size="xs"
              value={props.query}
              placeholder={t("changes.filter")}
              aria-label={t("changes.filter")}
              class="h-6 w-full pl-6 pr-6 text-2xs"
              onInput={(e) => props.onQuery(e.currentTarget.value)}
            />
            <Show when={props.query.length > 0}>
              <Button
                type="button"
                variant="icon"
                size="icon-2xs"
                class="absolute right-0.5"
                aria-label={t("changes.filter.clear")}
                onClick={() => props.onQuery("")}
              >
                <Icon name="x" class="size-3" />
              </Button>
            </Show>
          </div>
        </div>
      </Show>
    </div>
  );
}

/** Selected file header shared by session changes and repo/branch reviews. */
export function DiffFileHeader(props: {
  path: string;
  additions?: number;
  deletions?: number;
  patchText?: string;
  workspace?: string;
  layout?: "unified" | "split";
  onToggleLayout?: () => void;
  wrap?: boolean;
  onToggleWrap?: () => void;
  canPrev?: boolean;
  canNext?: boolean;
  onPrev?: () => void;
  onNext?: () => void;
  onOpenInFiles?: (path: string) => void;
  onClose?: () => void;
}) {
  const [copied, setCopied] = createSignal<"path" | "diff">();
  let timer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(timer));

  const flash = async (kind: "path" | "diff", text: string) => {
    if (!text) return;
    const ok = await copyText(text);
    if (!ok) return;
    clearTimeout(timer);
    setCopied(kind);
    timer = setTimeout(() => setCopied(undefined), 1500);
  };

  const fullPath = () => joinWorkspacePath(props.workspace, props.path);

  return (
    <div class="flex h-8 shrink-0 items-center gap-1.5 border-b border-border/50 bg-muted/15 px-2.5">
      <FileTypeIcon name={baseName(props.path)} />
      <span
        class="min-w-0 flex-1 truncate font-mono text-2xs text-foreground/85"
        title={props.path}
      >
        {props.path}
      </span>
      <DiffStats additions={props.additions ?? 0} deletions={props.deletions ?? 0} />
      <div class="flex shrink-0 items-center gap-0.5">
        <Show when={props.onPrev && props.onNext && (props.canPrev || props.canNext)}>
          <Tip label={t("changes.prevFile")}>
            <Button
              type="button"
              variant="icon"
              size="icon-2xs"
              aria-label={t("changes.prevFile")}
              disabled={!props.canPrev}
              onClick={props.onPrev}
            >
              <Icon name="chevron" class="size-3 rotate-180" />
            </Button>
          </Tip>
          <Tip label={t("changes.nextFile")}>
            <Button
              type="button"
              variant="icon"
              size="icon-2xs"
              aria-label={t("changes.nextFile")}
              disabled={!props.canNext}
              onClick={props.onNext}
            >
              <Icon name="chevron" class="size-3" />
            </Button>
          </Tip>
        </Show>
        <Show when={props.onToggleLayout}>
          <Tip label={props.layout === "split" ? t("changes.layout.unified") : t("changes.layout.split")}>
            <Button
              type="button"
              variant="icon"
              size="icon-2xs"
              class={props.layout === "split" ? "bg-secondary text-foreground" : ""}
              aria-label={props.layout === "split" ? t("changes.layout.unified") : t("changes.layout.split")}
              aria-pressed={props.layout === "split"}
              onClick={props.onToggleLayout}
            >
              <Icon name={props.layout === "split" ? "single-pane" : "split-col"} class="size-3" />
            </Button>
          </Tip>
        </Show>
        <Show when={props.onToggleWrap}>
          <Tip label={t("changes.wrap")}>
            <Button
              type="button"
              variant="icon"
              size="icon-2xs"
              class={props.wrap ? "bg-secondary text-foreground" : ""}
              aria-label={t("changes.wrap")}
              aria-pressed={props.wrap}
              onClick={props.onToggleWrap}
            >
              <Icon name="wrap-text" class="size-3" />
            </Button>
          </Tip>
        </Show>
        <Show when={props.onOpenInFiles}>
          <Tip label={t("changes.openInFiles")}>
            <Button
              type="button"
              variant="icon"
              size="icon-2xs"
              aria-label={t("changes.openInFiles")}
              onClick={() => props.onOpenInFiles?.(props.path)}
            >
              <Icon name="files" class="size-3" />
            </Button>
          </Tip>
        </Show>
        <DropdownMenu placement="bottom-end">
          <DropdownMenuTrigger
            variant="icon"
            size="icon-2xs"
            aria-label={t("changes.more")}
          >
            <Icon name="more" class="size-3.5" />
          </DropdownMenuTrigger>
          <DropdownMenuContent class="min-w-40">
            <DropdownMenuItem onSelect={() => void flash("path", props.path)}>
              <Icon name={copied() === "path" ? "check" : "copy"} class="size-3.5 text-muted-foreground" />
              <span class="flex-1">{copied() === "path" ? t("message.copied") : t("changes.copyPath")}</span>
            </DropdownMenuItem>
            <Show when={props.patchText}>
              {(patch) => (
                <DropdownMenuItem onSelect={() => void flash("diff", patch())}>
                  <Icon name={copied() === "diff" ? "check" : "code"} class="size-3.5 text-muted-foreground" />
                  <span class="flex-1">{copied() === "diff" ? t("message.copied") : t("changes.copyDiff")}</span>
                </DropdownMenuItem>
              )}
            </Show>
            <Show when={fullPath()}>
              {(abs) => (
                <DropdownMenuItem onSelect={() => void openInEditor("vscode", abs()).catch(() => {})}>
                  <Icon name="export" class="size-3.5 text-muted-foreground" />
                  <span class="flex-1">{t("files.vscode")}</span>
                </DropdownMenuItem>
              )}
            </Show>
          </DropdownMenuContent>
        </DropdownMenu>
        <Show when={props.onClose}>
          <Tip label={t("file.close")}>
            <Button
              type="button"
              variant="icon"
              size="icon-2xs"
              aria-label={t("file.close")}
              onClick={props.onClose}
            >
              <Icon name="x" class="size-3" />
            </Button>
          </Tip>
        </Show>
      </div>
    </div>
  );
}