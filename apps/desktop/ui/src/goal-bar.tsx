import { createEffect, createSignal, For, on, Show } from "solid-js";
import { clearGoal, setGoal, setGoalPaused } from "./api";
import { Icon } from "./icons";
import { t } from "./i18n";
import { explain, fadeSignal } from "./errors";
import { Tip } from "./tip";
import { GOAL_PRESETS } from "./goal-presets";
import { ACTION_MENU_GROUP_LABEL_CLASS, ACTION_MENU_ROW_CLASS } from "./composer-toolbar";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";

/** Set or clear the goal the service continues when this session goes idle. */
export function useGoal(
  sessionId: () => string,
  goal: () => string | undefined,
  met: () => boolean | undefined,
  paused: () => boolean | undefined,
  blocked: () => boolean | undefined,
  blockedReason: () => string | undefined,
) {
  const [draft, setDraft] = createSignal("");
  const [err, setErr] = fadeSignal("");
  const [busy, setBusy] = createSignal(false);
  const [open, setOpen] = createSignal(false);
  // The view arrives a beat after the write. Hold the text we just saved so
  // the strip does not collapse back to "set a goal" in that gap.
  const [held, setHeld] = createSignal<string | null>(null);
  // null follows the view. true/false is the pause we just wrote, until the
  // view agrees.
  const [heldPause, setHeldPause] = createSignal<boolean | null>(null);
  const [heldBlocked, setHeldBlocked] = createSignal<boolean | null>(null);
  const [heldMet, setHeldMet] = createSignal<boolean | null>(null);
  const shown = () => (held() === null ? goal() : held() || undefined);
  // A save rearms the goal before the view catches up. While that text is
  // held, the strip stays the active one.
  const metShown = () => {
    if (held() !== null) return false;
    if (heldMet() !== null) return heldMet() === true;
    return met() === true;
  };
  const pausedShown = () => {
    if (metShown()) return false;
    if (heldPause() !== null) return heldPause() === true;
    return paused() === true;
  };
  const blockedShown = () => {
    if (held() !== null || metShown()) return false;
    if (heldBlocked() !== null) return heldBlocked() === true;
    return blocked() === true;
  };

  createEffect(() => {
    if (heldPause() === (paused() === true)) setHeldPause(null);
  });

  createEffect(() => {
    if (heldBlocked() === (blocked() === true)) setHeldBlocked(null);
  });

  createEffect(() => {
    if (heldMet() === (met() === true)) setHeldMet(null);
  });

  createEffect(() => {
    const incoming = goal() ?? "";
    if (held() === incoming || (held() === "" && !goal())) setHeld(null);
  });

  // The composer can be re-pointed at another session without remounting;
  // nothing the old session left behind belongs in the new one's editor.
  createEffect(
    on(
      sessionId,
      () => {
        setHeld(null);
        setHeldPause(null);
        setHeldBlocked(null);
        setHeldMet(null);
        setErr("");
        setOpen(false);
        setDraft("");
      },
      { defer: true },
    ),
  );

  const openEditor = () => {
    setDraft(shown() ?? "");
    setErr("");
    setOpen(true);
  };

  const start = async (text: string) => {
    const goal = text.trim();
    if (!goal || busy()) return;
    setBusy(true);
    setErr("");
    try {
      await setGoal(sessionId(), goal);
      setHeld(goal);
      setHeldPause(false);
      setHeldBlocked(false);
      setHeldMet(false);
      setOpen(false);
    } catch (e) {
      setErr(explain(e, "goal.err"));
    } finally {
      setBusy(false);
    }
  };
  const save = () => start(draft());

  const remove = async () => {
    if (busy()) return;
    setBusy(true);
    setErr("");
    try {
      await clearGoal(sessionId());
      setHeld("");
      setHeldPause(null);
      setHeldBlocked(null);
      setHeldMet(null);
      setOpen(false);
    } catch (e) {
      setErr(explain(e, "goal.err"));
    } finally {
      setBusy(false);
    }
  };

  const hold = async (next: boolean) => {
    if (busy() || metShown()) return;
    setBusy(true);
    setErr("");
    try {
      await setGoalPaused(sessionId(), next);
      setHeldPause(next);
      setHeldBlocked(next ? null : false);
    } catch (e) {
      setErr(explain(e, "goal.err"));
    } finally {
      setBusy(false);
    }
  };

  return { draft, setDraft, err, busy, open, setOpen, shown, metShown, pausedShown, blockedShown, blockedReason, openEditor, start, save, remove, hold };
}

export type GoalCtl = ReturnType<typeof useGoal>;

/** The toolbar target is only worth its space while it can show or edit something. */
export function goalButtonShown(g: GoalCtl): boolean {
  return Boolean(g.shown() || g.metShown() || g.pausedShown() || g.open());
}

/**
 * The composer's goal button: a target glyph beside attach and auto-accept,
 * opening the editor as a popover above the toolbar.
 */
export function GoalButton(props: { g: GoalCtl }) {
  const g = () => props.g;
  let area: HTMLTextAreaElement | undefined;
  return (
    <Popover
      open={g().open()}
      onOpenChange={(o) => (o ? g().openEditor() : g().setOpen(false))}
      gutter={8}
      placement="top-start"
    >
      <Tip label={g().metShown() ? t("goal.restart") : g().shown() ? t("goal.edit_tip") : t("goal.set")} disabled={g().open()}>
        <PopoverTrigger
          variant="icon"
          size="icon-sm"
          class={`shrink-0 ${
            g().metShown() || g().pausedShown()
              ? "text-muted-foreground"
              : g().shown()
                ? "text-primary hover:text-primary"
                : "text-muted-foreground hover:text-foreground"
          }`}
          aria-pressed={Boolean(g().shown()) && !g().metShown()}
          aria-label={t("goal.label")}
        >
          <Icon name="target" class="size-4" />
        </PopoverTrigger>
      </Tip>
      <PopoverContent
        class="w-[min(22rem,calc(100vw-1rem))] p-0"
        aria-label={t("goal.label")}
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          area?.focus();
        }}
      >
        <textarea
          ref={area}
          rows={g().shown() ? 4 : 2}
          class="block w-full resize-none bg-transparent px-3.5 pt-3 pb-1 text-sm leading-relaxed placeholder:text-muted-foreground focus:outline-none"
          value={g().draft()}
          placeholder={t("goal.placeholder")}
          aria-label={t("goal.label")}
          disabled={g().busy()}
          onInput={(e) => g().setDraft(e.currentTarget.value)}
          onKeyDown={(e) => {
            // 229: the key went to the IME, which some webviews report without isComposing.
            if (e.isComposing || e.keyCode === 229) return;
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void g().save();
            }
          }}
        />
        <div class="flex items-center gap-2 px-3.5 pb-3 pt-1">
          <Show
            when={g().shown()}
            fallback={<span class="min-w-0 flex-1 text-2xs text-muted-foreground">{t("goal.hint")}</span>}
          >
            <Button
              type="button"
              size="xs"
              variant="quiet"
              class="pl-0 text-destructive hover:text-destructive"
              disabled={g().busy()}
              onClick={() => void g().remove()}
            >
              {t("goal.clear")}
            </Button>
          </Show>
          <Button
            type="button"
            size="xs"
            class="ml-auto"
            disabled={g().busy() || !g().draft().trim()}
            onClick={() => void g().save()}
          >
            {g().metShown() ? t("goal.restart") : g().shown() ? t("goal.update") : t("goal.save")}
          </Button>
        </div>
        <Show when={g().err()}>
          <p class="px-3.5 pb-3 text-2xs text-destructive">{g().err()}</p>
        </Show>
        <Show when={!g().shown() || g().metShown()}>
          <div class="border-t border-border p-1.5">
            <div class={ACTION_MENU_GROUP_LABEL_CLASS}>{t("goal.quick")}</div>
            <For each={GOAL_PRESETS}>
              {(preset) => (
                <Button
                  type="button"
                  variant="quiet"
                  class={ACTION_MENU_ROW_CLASS}
                  data-goal-preset={preset.id}
                  disabled={g().busy()}
                  onClick={() => void g().start(t(preset.text))}
                >
                  <Icon name={preset.icon} class="size-3.5 shrink-0 text-muted-foreground" />
                  <span class="shrink-0">{t(preset.label)}</span>
                  <span class="ml-auto min-w-0 truncate pl-2 text-right text-2xs text-muted-foreground">
                    {t(preset.detail)}
                  </span>
                </Button>
              )}
            </For>
          </div>
        </Show>
      </PopoverContent>
    </Popover>
  );
}

/**
 * The goal as a strip attached to the top of the composer, in the same family
 * as the plan and queued strips it stacks with.
 */
export function GoalStrip(props: { g: GoalCtl }) {
  const g = () => props.g;
  return (
    <Show when={g().shown()}>
      {(text) => (
        <div class="expand-in rounded-t-2xl border border-b-0 border-input bg-secondary/70 px-3 pb-4 pt-2">
          <div class="flex items-center gap-2">
            <Icon
              name={g().metShown() ? "check" : "target"}
              class={`size-3.5 shrink-0 ${g().metShown() || g().pausedShown() ? "text-muted-foreground" : "text-primary"}`}
            />
            <span class="shrink-0 text-2xs font-medium text-muted-foreground">
              {g().metShown() ? t("goal.met") : g().blockedShown() ? t("goal.blocked") : g().pausedShown() ? t("goal.paused") : t("goal.label")}
            </span>
            <Tip label={g().blockedShown() ? (g().blockedReason?.() ?? text()) : text()} class="min-w-0 flex-1">
              <Button
                type="button"
                variant="quiet"
                class="h-auto min-w-0 flex-1 justify-start px-0 py-0 font-normal"
                onClick={() => g().openEditor()}
              >
                <span class={`truncate text-xs ${g().metShown() || g().pausedShown() ? "text-muted-foreground" : "text-foreground/80"}`}>{g().blockedShown() ? (g().blockedReason?.() ?? text()) : text()}</span>
              </Button>
            </Tip>
            <Show when={!g().metShown()}>
              <Tip label={g().pausedShown() || g().blockedShown() ? t("goal.resume") : t("goal.pause")}>
                <Button
                  type="button"
                  variant="icon"
                  size="icon-2xs"
                  class="shrink-0 hover:bg-background"
                  aria-label={g().pausedShown() || g().blockedShown() ? t("goal.resume") : t("goal.pause")}
                  aria-pressed={g().pausedShown() || g().blockedShown()}
                  disabled={g().busy()}
                  onClick={() => void g().hold(!g().blockedShown() && !g().pausedShown())}
                >
                  <Icon
                    name={g().pausedShown() || g().blockedShown() ? "play" : "pause"}
                    class="size-3.5"
                  />
                </Button>
              </Tip>
            </Show>
            <Button
              type="button"
              size="icon-2xs"
              variant="icon"
              class="shrink-0 hover:bg-background"
              aria-label={t("goal.clear_aria")}
              disabled={g().busy()}
              onClick={() => void g().remove()}
            >
              <Icon name="x" class="size-3" />
            </Button>
          </div>
        </div>
      )}
    </Show>
  );
}
