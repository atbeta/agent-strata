import { createMemo, createSignal, For, Show, type JSX } from "solid-js";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Icon, type Name as IconName } from "./icons";
import { Tip } from "./tip";
import { t } from "./i18n";

export interface ComposerAction {
  id: string;
  label: string;
  detail?: string;
  icon: IconName;
  onSelect: () => void;
}

export interface ComposerActionGroup {
  id: string;
  label: string;
  items: ComposerAction[];
}

/** The menu row grammar other composer menus reuse so adjacent popovers read as one control. */
export const ACTION_MENU_GROUP_LABEL_CLASS = "px-2 pb-1 pt-1.5 text-2xs font-medium text-muted-foreground";
export const ACTION_MENU_ROW_CLASS =
  "h-auto w-full justify-start gap-2.5 rounded-md px-2 py-1.5 text-left text-xs font-normal text-foreground hover:bg-secondary hover:text-foreground focus-visible:bg-secondary focus-visible:ring-0";

/**
 * The composer's footer row: actions and session context on the left, the
 * model and its effort on the right, then send and stop. Pickers arrive as
 * slot functions rather than elements because agent and effort render twice —
 * inline on wide columns and inside the compact popover the narrow one gets —
 * and a single DOM node cannot live in both places.
 */
export function ComposerToolbar(props: {
  context: () => JSX.Element;
  agent?: () => JSX.Element;
  model?: () => JSX.Element;
  effort?: () => JSX.Element;
  actionGroups?: ComposerActionGroup[];
  actionAnchor?: () => HTMLElement | undefined;
  /**
   * The auto-accept switch, next to attach and for the same reason: both are
   * about what happens when this message goes out, and the reader is already
   * looking here. It was in the header, where the eye goes to inspect a
   * transcript, which is not a question this answers.
   */
  permission?: () => JSX.Element;
  /** The session goal button, in the same left cluster as attach and permission. */
  goal?: () => JSX.Element;
  generating: boolean;
  stopping: boolean;
  canSend: boolean;
  onSend: () => void;
  onStop: () => void;
}) {
  const gear = () => props.agent !== undefined || props.effort !== undefined;
  const groups = createMemo(() => props.actionGroups?.filter((group) => group.items.length > 0) ?? []);
  return (
    <div class="composer-toolbar flex items-center gap-1.5 px-2.5 pb-2.5">
      <Show when={groups().length > 0}>
        <ComposerActionMenu groups={groups()} anchor={props.actionAnchor} />
      </Show>
      {props.permission?.()}
      {props.goal?.()}
      <span class="composer-wide-slot">{props.agent?.()}</span>
      <div class="ml-auto flex min-w-0 items-center gap-1">
        <span class="mr-0.5 flex shrink-0 items-center">{props.context()}</span>
        <span class="min-w-0">{props.model?.()}</span>
        <span class="composer-wide-slot">{props.effort?.()}</span>
        <Show when={gear()}>
          <span class="composer-compact-slot">
            <Popover gutter={6} placement="top-end">
              <Tip label={t("composer.more")}>
                <PopoverTrigger
                  variant="icon"
                  size="icon-sm"
                  class="shrink-0"
                  aria-label={t("composer.more")}
                >
                  <Icon name="gear" class="size-4" />
                </PopoverTrigger>
              </Tip>
              <PopoverContent class="w-52 p-2">
                <Show when={props.agent}>
                  <p class="px-1 pb-0.5 text-2xs text-muted-foreground">{t("picker.agent")}</p>
                  {props.agent?.()}
                </Show>
                <Show when={props.effort}>
                  <p class="mt-1 px-1 pb-0.5 text-2xs text-muted-foreground">{t("picker.effort")}</p>
                  {props.effort?.()}
                </Show>
              </PopoverContent>
            </Popover>
          </span>
        </Show>
        <Show when={props.generating}>
          <Tip label={props.stopping ? t("composer.stopping") : t("composer.stop")}>
            <Button
              type="button"
              size="icon-sm"
              variant="icon"
              class="surface-action shrink-0 bg-foreground text-background transition-opacity hover:bg-foreground hover:text-background hover:opacity-90"
              disabled={props.stopping}
              aria-label={props.stopping ? t("composer.stopping_aria") : t("composer.stop")}
              onClick={() => props.onStop()}
            >
              <span class="h-2.5 w-2.5 rounded-[2px] bg-background" />
            </Button>
          </Tip>
        </Show>
        {/* Sending is not gated on the run. A message sent while the agent
            is writing goes into the session now and is answered at the next
            loop boundary, which is what OpenCode does — the transcript shows
            it as queued until then. */}
        <Tip label={props.canSend ? t("composer.send") : t("composer.type")}>
          <Button
            type="button"
            size="icon-sm"
            variant={props.canSend ? "default" : "secondary"}
            class={
              props.canSend
                ? "surface-action shrink-0 transition-opacity"
                : "shrink-0 text-muted-foreground shadow-none transition-opacity"
            }
            disabled={!props.canSend}
            aria-label={props.canSend ? t("composer.send") : t("composer.type")}
            onClick={() => props.onSend()}
          >
            <svg
              viewBox="0 0 16 16"
              class="h-3.5 w-3.5"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <path d="M8 12.5v-9M3.8 7.3 8 3l4.2 4.3" />
            </svg>
          </Button>
        </Tip>
      </div>
    </div>
  );
}

function ComposerActionMenu(props: { groups: ComposerActionGroup[]; anchor?: () => HTMLElement | undefined }) {
  const [open, setOpen] = createSignal(false);
  let panel: HTMLDivElement | undefined;
  let restoreFocus = true;
  const buttons = () =>
    Array.from(panel?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []);
  const choose = (action: ComposerAction) => {
    restoreFocus = false;
    setOpen(false);
    action.onSelect();
  };
  return (
    <Popover open={open()} onOpenChange={setOpen} anchorRef={props.anchor} gutter={8} placement="top-start">
      <Tip label={t("composer.actions")} disabled={open()}>
        <PopoverTrigger
          variant="icon"
          size="icon-sm"
          class="shrink-0"
          aria-label={t("composer.actions")}
        >
          <Icon
            name="plus"
            class={`size-4 transition-transform duration-150 motion-reduce:transition-none ${open() ? "rotate-45" : ""}`}
          />
        </PopoverTrigger>
      </Tip>
      <PopoverContent
        ref={(el: HTMLDivElement) => (panel = el)}
        class="max-h-[calc(100vh-6rem)] w-[min(22rem,calc(100vw-1rem))] overflow-y-auto p-1.5"
        aria-label={t("composer.actions")}
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          buttons()[0]?.focus();
        }}
        onCloseAutoFocus={(e) => {
          if (!restoreFocus) e.preventDefault();
          restoreFocus = true;
        }}
        onKeyDown={(e) => {
          const rows = buttons();
          if (e.key === "Enter") {
            const current = rows.find((row) => row === document.activeElement);
            if (current) {
              e.preventDefault();
              current.click();
            }
            return;
          }
          if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
          e.preventDefault();
          e.stopPropagation();
          if (!rows.length) return;
          const current = rows.indexOf(document.activeElement as HTMLButtonElement);
          const next =
            e.key === "Home"
              ? 0
              : e.key === "End"
                ? rows.length - 1
                : e.key === "ArrowDown"
                  ? (current + 1) % rows.length
                  : (current - 1 + rows.length) % rows.length;
          rows[next]?.focus();
        }}
      >
        <div role="menu" aria-label={t("composer.actions")}>
          {/* Streaming rebuilds both arrays. Key both levels by id so the
              pressed button survives until click and runs its latest handler. */}
          <For each={props.groups.map((group) => group.id)}>
            {(_, groupIndex) => {
              const group = () => props.groups[groupIndex()]!;
              return (
                <>
                  <div class={ACTION_MENU_GROUP_LABEL_CLASS}>{group().label}</div>
                  <For each={group().items.map((item) => item.id)}>
                    {(id, itemIndex) => {
                      const action = () => group().items[itemIndex()]!;
                      return (
                        <Button
                          type="button"
                          variant="quiet"
                          role="menuitem"
                          class={ACTION_MENU_ROW_CLASS}
                          data-action={id}
                          onClick={() => choose(action())}
                        >
                          <Icon name={action().icon} class="size-3.5 shrink-0 text-muted-foreground" />
                          <span class="shrink-0">{action().label}</span>
                          <Show when={action().detail}>
                            <span class="ml-auto min-w-0 truncate pl-2 text-right text-2xs text-muted-foreground">
                              {action().detail}
                            </span>
                          </Show>
                        </Button>
                      );
                    }}
                  </For>
                </>
              );
            }}
          </For>
        </div>
      </PopoverContent>
    </Popover>
  );
}
