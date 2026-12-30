import { explain } from "./errors";
import { createSignal, onCleanup, onMount, Show, type JSX } from "solid-js";
import { downloadExport, fmtUsd, folderLabel, realWorkspace, type SessionView } from "./api";
import { copyText } from "./clipboard";
import { Icon } from "./icons";
import { t } from "./i18n";
import { displayTitle } from "./session-title";
import { inDesktopShell, shellPlatform } from "./shell";
import { Tip } from "./tip";
import { ToggleIcon } from "./header-toggle";
import { toggleClasses } from "./toggle-state";
import { LayoutSwitcher, type SessionRowSummary } from "./pane-stage";
import type { LayoutPreset, PaneWorkspaceState, SplitDir } from "./pane-tree";
import type { useSessionSearch } from "./session-search";
import { McpAttentionMark, type useMcpTools } from "./session-tools";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

/** Ctrl on a PC, ⌘ on a Mac. The tooltip used to say "Ctrl+F" on every platform. */
function findKey(): string {
  return shellPlatform() === "macos" ? "⌘F" : "Ctrl+F";
}

/**
 * A header panel toggle: icon button, quiet at rest, filled while its panel is
 * open.
 *
 * Five of these sit in one row — search, terminal, files, replay, tools — and
 * each had the same class string written out again with the selected state
 * interpolated, so adding a sixth meant copying a ternary. None of them drew a
 * focus ring either, which left tabbing across the header moving an invisible
 * cursor past five controls.
 *
 * `expanded` and `pressed` are separate because the search button answers
 * `aria-expanded` (it reveals a field) while the rest answer `aria-pressed`
 * (they toggle a surface that stays in the layout).
 */
function PanelToggle(props: {
  label: string;
  on: boolean;
  expanded?: boolean;
  pressed?: boolean;
  /** the colour an open toggle's icon takes, when open means more than "a panel is showing" */
  tone?: string;
  /** the trigger counts as inside its own panel, so dismissing must name it */
  bindRef?: (el: HTMLButtonElement | undefined) => void;
  onClick: () => void;
  children: JSX.Element;
}) {
  return (
    <Button
      ref={props.bindRef}
      type="button"
      size="icon-sm"
      variant="icon"
      class={toggleClasses(props.on)}
      aria-label={props.label}
      aria-expanded={props.expanded}
      aria-pressed={props.pressed}
      onClick={props.onClick}
    >
      <ToggleIcon on={props.on} tone={props.tone}>
        {props.children}
      </ToggleIcon>
    </Button>
  );
}

type Bind = (el: HTMLButtonElement | undefined) => void;

/**
 * Below this header content-box width, secondary actions fold into the More
 * menu so the title keeps breathing room. Above it, every control sits directly
 * in the row and the More button is omitted completely.
 */
export const HEADER_COMPACT_PX = 560;

/**
 * The loaded session's header row: where the reader is, and the session's own
 * controls.
 *
 * The state behind every toggle stays with the session. The anchored panels
 * dismiss against their triggers, so each trigger is handed back through a
 * `bind*` callback rather than kept here.
 */
export function SessionHeader(props: {
  view: SessionView;
  sessions: SessionRowSummary[];
  branch: string | undefined;
  /** the session's backend is on another machine: the badge the reader keeps seeing */
  remote?: boolean;
  opencode: boolean;
  search: ReturnType<typeof useSessionSearch>;
  tools: ReturnType<typeof useMcpTools>;
  terminalAvailable: boolean;
  terminalOn: boolean;
  onToggleTerminal: () => void;
  traceOn: boolean;
  onToggleTrace: () => void;
  panelVisible: boolean;
  onTogglePanel: () => void;
  workspace: PaneWorkspaceState;
  onPreset: (preset: LayoutPreset) => void;
  onSplit: (dir: SplitDir) => void;
  onToggleZoom: () => void;
  onError: (message: string) => void;
  bindSearchTrigger: Bind;
  bindMcpTrigger: Bind;
  bindSkillsTrigger: Bind;
  bindMoreTrigger: Bind;
  bindPanelTrigger: Bind;
}) {
  const exportSession = () =>
    void downloadExport(props.view.session_id, props.view.title).catch((err) =>
      props.onError(explain(err, "error.sessionExport")),
    );
  const [copied, setCopied] = createSignal<"path" | "branch">();
  let copyToken = 0;
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  const [compact, setCompact] = createSignal(false);
  const hasSkills = () =>
    props.opencode && (props.tools.skillsAvailable ? props.tools.skillsAvailable() : props.tools.skills() !== undefined);
  let headerEl: HTMLElement | undefined;
  onMount(() => {
    if (!headerEl) return;
    // Measure the header's content box so the single `compact()` signal drives
    // both the direct buttons and the portaled More menu without disagreement.
    const measure = () => {
      const style = getComputedStyle(headerEl!);
      const inline =
        headerEl!.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0);
      setCompact(inline < HEADER_COMPACT_PX);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(headerEl);
    onCleanup(() => observer.disconnect());
  });
  const copyChip = async (kind: "path" | "branch", text: string) => {
    const mine = ++copyToken;
    clearTimeout(copyTimer);
    setCopied(undefined);
    const ok = await copyText(text);
    if (mine !== copyToken) return;
    if (!ok) return props.onError(t("error.copy"));
    setCopied(kind);
    copyTimer = setTimeout(() => setCopied(undefined), 1500);
  };

  return (
    <header
      ref={headerEl}
      class="@container flex h-9 shrink-0 items-center gap-3 border-b border-border/50 pr-2.5 pl-4 select-none"
      data-tauri-drag-region={inDesktopShell() ? "" : undefined}
    >
      <div class="@container/identity flex min-w-0 flex-1 items-center gap-1.5">
        <Show when={props.view.parent_session_id}>
          {(parentId) => {
            const parent = () => props.sessions.find((s) => s.summary.session_id === parentId());
            return (
              <>
                <Button
                  type="button"
                  variant="quiet"
                  size="sm"
                  class="h-auto min-w-0 max-w-[min(12rem,24%)] px-0 py-0 text-sm"
                  onClick={() => {
                    location.hash = `/session/${encodeURIComponent(parentId())}`;
                  }}
                >
                  {/* The ellipsis belongs on the label: the button
                      centres what it holds, so a long parent name
                      was cut at both ends rather than at the end. */}
                  <span class="min-w-0 truncate">{parent()?.title || t("session.child.back")}</span>
                </Button>
                {/* The parent is a link back and the h1 is where we
                    are — without a mark between them the two titles
                    read as one run-on name. */}
                <Icon
                  name="chevron-right"
                  class="size-3 shrink-0 text-faint-foreground"
                />
              </>
            );
          }}
        </Show>
        {/* Let the title hug its own width so workspace and branch read beside it
            as location context, while still truncating cleanly before colliding. */}
        <div class="min-w-24 max-w-full shrink">
          <h1
            class="truncate text-sm font-medium"
            title={displayTitle(props.view.title) ?? t("session.untitled")}
          >
            {displayTitle(props.view.title) ?? t("session.untitled")}
          </h1>
        </div>
        <Show when={realWorkspace(props.view.workspace) || props.remote || props.branch}>
          <span
            aria-hidden="true"
            class={`mx-0.5 h-3 w-px shrink-0 bg-border/80 ${
              props.remote
                ? "@max-[260px]/identity:hidden"
                : realWorkspace(props.view.workspace)
                  ? "@max-[360px]/identity:hidden"
                  : "@max-[440px]/identity:hidden"
            }`}
          />
        </Show>
        <Show when={realWorkspace(props.view.workspace)}>
          {(ws) => (
            <Tip
              label={copied() === "path" ? t("message.copied") : ws()}
              class="min-w-0 shrink-[2] @max-[360px]/identity:hidden"
            >
              <Button
                type="button"
                variant="quiet"
                size="xs"
                class="min-w-0 max-w-full px-1.5 font-mono text-2xs font-normal hover:bg-secondary"
                aria-label={copied() === "path" ? t("message.copied") : t("header.copyPath")}
                onClick={() => void copyChip("path", ws())}
              >
                <span class="min-w-0 truncate">{folderLabel(ws())}</span>
              </Button>
            </Tip>
          )}
        </Show>
        <Show when={props.remote}>
          <Tip label={t("session.remote.tip")} class="shrink-0 @max-[260px]/identity:hidden">
            <span class="flex shrink-0 items-center gap-1 rounded-sm bg-secondary/60 px-1.5 py-0.5 text-2xs text-muted-foreground">
              {t("session.remote.badge")}
            </span>
          </Tip>
        </Show>
        <Show when={props.branch}>
          {(branch) => (
            <Tip
              label={copied() === "branch" ? t("message.copied") : branch()}
              class="min-w-0 shrink-[3] @max-[440px]/identity:hidden"
            >
              <Button
                type="button"
                variant="quiet"
                size="xs"
                class="min-w-0 max-w-full gap-1 px-1.5 font-mono text-2xs font-normal hover:bg-secondary"
                aria-label={copied() === "branch" ? t("message.copied") : t("header.copyBranch")}
                onClick={() => void copyChip("branch", branch())}
              >
                <Icon name="branch" class="h-3 w-3 shrink-0" />
                <span class="min-w-0 truncate">{branch()}</span>
              </Button>
            </Tip>
          )}
        </Show>
        <Show when={props.view.totals.cost_usd > 0}>
          <div class="ml-auto flex shrink-0 items-center gap-2.5 @max-[320px]/identity:hidden">
            <Tip label={t("header.cost.tip", { amount: fmtUsd(props.view.totals.cost_usd) })}>
              <span class="font-mono text-2xs text-faint-foreground tabular-nums">
                {fmtUsd(props.view.totals.cost_usd)}
              </span>
            </Tip>
            <span aria-hidden="true" class="h-3.5 w-px shrink-0 bg-border/80" />
          </div>
        </Show>
      </div>
      <span class="flex shrink-0 items-center gap-0.5">
        <Tip label={t("session.search.tip", { shortcut: findKey() })}>
          <PanelToggle
            label={t("session.search.label")}
            on={props.search.searchOpen()}
            expanded={props.search.searchOpen()}
            onClick={() => (props.search.searchOpen() ? props.search.closeSearch() : props.search.openSearch())}
            bindRef={props.bindSearchTrigger}
          >
            <Icon name="search" />
          </PanelToggle>
        </Tip>
        <Show when={!compact()}>
          <Show when={props.terminalAvailable}>
            <Tip label={props.terminalOn ? t("terminal.hide") : t("terminal.show")}>
              <PanelToggle
                label={props.terminalOn ? t("terminal.hide") : t("terminal.show")}
                on={props.terminalOn}
                pressed={props.terminalOn}
                onClick={props.onToggleTerminal}
              >
                <Icon name="terminal" />
              </PanelToggle>
            </Tip>
          </Show>
          <Show when={props.opencode}>
            <Tip label={t("mcp.title")}>
              <PanelToggle
                label={t("mcp.title")}
                on={props.tools.mcpOpen()}
                pressed={props.tools.mcpOpen()}
                onClick={props.tools.toggleMcpPanel}
                bindRef={props.bindMcpTrigger}
              >
                <span class="relative inline-flex">
                  <Icon name="mcp" />
                  <McpAttentionMark tone={props.tools.attention()} />
                </span>
              </PanelToggle>
            </Tip>
          </Show>
          <Show when={hasSkills()}>
            <Tip label={t("skill.title")}>
              <PanelToggle
                label={t("skill.title")}
                on={props.tools.skillsOpen()}
                pressed={props.tools.skillsOpen()}
                onClick={props.tools.toggleSkillsPanel}
                bindRef={props.bindSkillsTrigger}
              >
                <Icon name="scroll-text" />
              </PanelToggle>
            </Tip>
          </Show>
          <Tip label={props.traceOn ? t("trace.close") : t("trace.replay")}>
            <PanelToggle
              label={props.traceOn ? t("trace.close") : t("trace.replay")}
              on={props.traceOn}
              pressed={props.traceOn}
              onClick={props.onToggleTrace}
            >
              <Icon name="replay" />
            </PanelToggle>
          </Tip>
          <Tip label={t("header.export")}>
            <Button
              type="button"
              size="icon-sm"
              variant="icon"
              aria-label={t("header.export")}
              onClick={exportSession}
            >
              <Icon name="export" />
            </Button>
          </Tip>
        </Show>
        <LayoutSwitcher
          workspace={props.workspace}
          onPreset={props.onPreset}
          onSplit={props.onSplit}
          onToggleZoom={props.onToggleZoom}
        />
        <Show when={compact()}>
          <DropdownMenu placement="bottom-end">
            <DropdownMenuTrigger
              ref={(el: HTMLButtonElement) => props.bindMoreTrigger(el)}
              variant="icon"
              size="icon-sm"
              class={`relative ${toggleClasses(
                props.traceOn || props.terminalOn || props.tools.mcpOpen() || props.tools.skillsOpen(),
              )}`}
              aria-label={t("header.more")}
            >
              <Icon name="more" class="size-4" />
              <McpAttentionMark tone={props.opencode ? props.tools.attention() : undefined} />
            </DropdownMenuTrigger>
            <DropdownMenuContent class="min-w-48">
              <Show when={props.terminalAvailable}>
                <DropdownMenuItem onSelect={props.onToggleTerminal}>
                  <Icon name="terminal" class="size-3.5 text-muted-foreground" />
                  <span class="flex-1">{props.terminalOn ? t("terminal.hide") : t("terminal.show")}</span>
                  <Show when={props.terminalOn}><Icon name="check" class="size-3.5" /></Show>
                </DropdownMenuItem>
              </Show>
              <Show when={props.opencode}>
                <DropdownMenuItem onSelect={props.tools.toggleMcpPanel}>
                  <span class="relative inline-flex">
                    <Icon name="mcp" class="size-3.5 text-muted-foreground" />
                    <McpAttentionMark tone={props.tools.attention()} />
                  </span>
                  <span class="flex-1">{t("mcp.title")}</span>
                  <Show when={props.tools.mcpOpen()}><Icon name="check" class="size-3.5" /></Show>
                </DropdownMenuItem>
              </Show>
              <Show when={hasSkills()}>
                <DropdownMenuItem onSelect={props.tools.toggleSkillsPanel}>
                  <Icon name="scroll-text" class="size-3.5 text-muted-foreground" />
                  <span class="flex-1">{t("skill.title")}</span>
                  <Show when={props.tools.skillsOpen()}><Icon name="check" class="size-3.5" /></Show>
                </DropdownMenuItem>
              </Show>
              <DropdownMenuItem onSelect={props.onToggleTrace}>
                <Icon name="replay" class="size-3.5 text-muted-foreground" />
                <span class="flex-1">{props.traceOn ? t("trace.close") : t("trace.replay")}</span>
                <Show when={props.traceOn}><Icon name="check" class="size-3.5" /></Show>
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={exportSession}>
                <Icon name="export" class="size-3.5 text-muted-foreground" />
                <span class="flex-1">{t("header.export")}</span>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </Show>
        <Tip label={t(props.panelVisible ? "panel.hide" : "panel.show")}>
          <PanelToggle
            label={t(props.panelVisible ? "panel.hide" : "panel.show")}
            on={props.panelVisible}
            pressed={props.panelVisible}
            bindRef={props.bindPanelTrigger}
            onClick={props.onTogglePanel}
          >
            <Icon name="panel-right" />
          </PanelToggle>
        </Tip>
      </span>
    </header>
  );
}
