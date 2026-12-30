import { createEffect, createSignal, Show } from "solid-js";
import { Icon } from "./icons";
import { t } from "./i18n";
import type { SessionStatus } from "./session-status";
import { SessionStatusMark } from "@/components/ui/session-status";
import { ShellMark } from "./shell-mark";
import { ListRow } from "@/components/ui/list-row";
import { cn } from "@/lib/utils";
import type { SessionSource } from "./api";
import { sourceColor, sourceLabel } from "./source-color";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";

export function SessionListItem(props: {
  id: string;
  title: string;
  active: boolean;
  status: SessionStatus;
  time: string;
  onOpen: () => void;
  onRename: (title: string) => Promise<void>;
  onArchive: () => Promise<void>;
  onDelete: () => void;
  /** A delete is running in the background; keep the row visible but inactive. */
  deleting?: boolean;
  /** Whether the row sits in the pinned group; the menu reads one of two words. */
  pinned: boolean;
  onTogglePin: () => void;
  /**
   * Open the usage-compare picker with this session already chosen.
   * Absent when there is no second session to pick.
   */
  onCompare?: () => void;
  /** Open this session in a side-by-side split pane. */
  onSplitOpen?: () => void;
  /** Which server the session came from; a disconnected one dims the row. */
  source?: SessionSource;
  /** Draw the source's colour: only worth it while the list holds more than one source. */
  showSource?: boolean;
  /** A server the shell has not exited. */
  shell?: { command: string; detail: string };
}) {
  const [editing, setEditing] = createSignal(false);
  const [draft, setDraft] = createSignal(props.title);
  const [menuOpen, setMenuOpen] = createSignal(false);
  // A fast session lookup can open the confirmation while the exiting menu
  // still owns focus. Let the menu restore focus before starting the lookup.
  let deleteRequested = false;
  let renameInput: HTMLInputElement | undefined;
  const afterMenuClose = (event: Event) => {
    if (editing()) {
      event.preventDefault();
      queueMicrotask(() => {
        renameInput?.focus();
        renameInput?.select();
      });
      return;
    }
    if (!deleteRequested) return;
    deleteRequested = false;
    queueMicrotask(() => props.onDelete());
  };
  // Hover and keyboard focus reveal the action button via pure CSS (`group-hover`
  // / `group-focus-within`) so scrolling the sidebar under a stationary pointer
  // triggers zero reactive updates per row; only an open portal menu needs JS.
  const offline = () => props.source?.connected === false;

  createEffect(() => {
    if (!editing()) setDraft(props.title);
  });

  const commit = async () => {
    const title = draft().trim();
    setEditing(false);
    if (!title || title === props.title) return;
    await props.onRename(title);
  };

  /**
   * One list of actions behind two surfaces: the hover `···` and a right-click
   * on the row itself. Both menus draw the same items — a row's actions should
   * not depend on which gesture found them.
   */
  const menuItems = (Item: typeof DropdownMenuItem, Separator: typeof DropdownMenuSeparator) => (
    <>
      <Item
        onSelect={() => {
          setDraft(props.title);
          setEditing(true);
        }}
      >
        <Icon name="square-pen" class="size-3.5 text-muted-foreground" />
        {t("sidebar.session.rename")}
      </Item>
      <Item onSelect={() => props.onTogglePin()}>
        {/* The item is one action, so the icon says which action: a pin that
            is already in means the click takes it out. */}
        <Icon name={props.pinned ? "unpin" : "pin"} class="size-3.5 rotate-45 text-muted-foreground" />
        {t(props.pinned ? "sidebar.session.unpin" : "sidebar.session.pin")}
      </Item>
      <Show when={props.onSplitOpen}>
        <Item onSelect={() => props.onSplitOpen?.()}>
          <Icon name="split-row" class="size-3.5 text-muted-foreground" />
          {t("pane.split.right")}
        </Item>
      </Show>
      {/* Usage compare stays behind the session, and only once another
          session exists. It used to be a mode of the whole list. */}
      <Show when={props.onCompare}>
        <Item onSelect={() => props.onCompare?.()}>
          <Icon name="compare" class="size-3.5 text-muted-foreground" />
          {t("sidebar.session.compare")}
        </Item>
      </Show>
      <Separator />
      <Item onSelect={() => void props.onArchive()}>
        <Icon name="archive" class="size-3.5 text-muted-foreground" />
        {t("sidebar.session.archive")}
      </Item>
      <Item class="text-destructive" onSelect={() => { deleteRequested = true; }}>
        <Icon name="trash" class="size-3.5" />
        {t("sidebar.session.delete")}
      </Item>
    </>
  );

  return (
    <ContextMenu>
      <ContextMenuTrigger class="contents" disabled={editing() || props.deleting}>
        <ListRow
          sessionId={props.id}
          active={props.active}
          onOpen={props.onOpen}
          disabled={editing() || props.deleting}
          class={cn("group", offline() && !props.active && "opacity-55")}
        >
          {/* Left of everything and outside the row's flow: a colour the eye
              sorts by without reading, never a word that costs title width. */}
          <Show when={props.showSource && props.source?.color !== undefined && props.source}>
            {(source) => (
              <span class="absolute inset-y-0 left-0 flex w-2 items-center justify-center" title={sourceLabel(source())}>
                <span
                  class={cn("h-4 w-[3px] rounded-full", !source().connected && "opacity-50")}
                  style={{ "background-color": sourceColor(source().color!) }}
                />
              </span>
            )}
          </Show>
          <SessionStatusMark status={props.status} iconOnly class="w-3.5 justify-center" />
          <Show when={props.shell}>
            {(shell) => <ShellMark command={shell().command} detail={shell().detail} />}
          </Show>
          {/* No pin on the row. A pinned row only ever renders inside the 置顶
              group, whose header already says so, and a mark here pushed its
              title 20px right of every other row's — the one line a list of
              titles has to keep straight. Projects do the same: the folder is
              on the header, the rows carry nothing. */}
          <Show
            when={editing()}
            fallback={
              <span class={cn("min-w-0 flex-1 truncate text-sm leading-none", props.active && "font-medium")}>
                {props.title}
              </span>
            }
          >
            <input
              ref={(el) => {
                renameInput = el;
                el.focus();
                el.select();
              }}
              class="min-w-0 flex-1 rounded-sm bg-background px-1 py-0.5 text-sm leading-none focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              aria-label={t("sidebar.session.rename")}
              value={draft()}
              onClick={(e) => e.stopPropagation()}
              onInput={(e) => setDraft(e.currentTarget.value)}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === "Enter") void commit();
                if (e.key === "Escape") setEditing(false);
              }}
              onBlur={() => void commit()}
            />
          </Show>
          <Show when={!editing()}>
            {/* Keep the time in flow even when the menu replaces it. A short
                time only needs enough room for the action button. */}
            <span
              data-row-time=""
              class={`pointer-events-none min-w-[var(--control-icon-sm)] shrink-0 whitespace-nowrap text-right text-2xs text-faint-foreground tabular-nums group-hover:invisible group-focus-within:invisible ${
                menuOpen() ? "invisible" : ""
              }`}
            >
              {props.deleting ? t("sidebar.session.deleting") : props.time}
            </span>
            <DropdownMenu placement="bottom-end" open={menuOpen()} onOpenChange={setMenuOpen}>
              <DropdownMenuTrigger
                variant="icon"
                size="icon-xs"
                disabled={props.deleting}
                class={`absolute inset-y-0 right-1 my-auto hover:bg-background ${
                  menuOpen()
                    ? ""
                    : "invisible pointer-events-none group-hover:visible group-hover:pointer-events-auto group-focus-within:visible group-focus-within:pointer-events-auto"
                }`}
                aria-label={t("sidebar.session.actions")}
                data-row-menu=""
                tabIndex={0}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => e.stopPropagation()}
              >
                <Icon name="more" class="size-3.5" />
              </DropdownMenuTrigger>
              <DropdownMenuContent class="min-w-40" onCloseAutoFocus={afterMenuClose}>
                {menuItems(DropdownMenuItem, DropdownMenuSeparator)}
              </DropdownMenuContent>
            </DropdownMenu>
          </Show>
        </ListRow>
      </ContextMenuTrigger>
      <ContextMenuContent class="min-w-40" onCloseAutoFocus={afterMenuClose}>
        {menuItems(
          ContextMenuItem as unknown as typeof DropdownMenuItem,
          ContextMenuSeparator as unknown as typeof DropdownMenuSeparator,
        )}
      </ContextMenuContent>
    </ContextMenu>
  );
}
