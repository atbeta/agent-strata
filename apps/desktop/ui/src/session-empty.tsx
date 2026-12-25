import { For, Show, type JSX } from "solid-js";
import { folderLabel, realWorkspace } from "./api";
import { isMacPlatform } from "./commands";
import { Icon } from "./icons";
import { t } from "./i18n";
import { Button } from "@/components/ui/button";

/**
 * What a session with nothing in it says about itself.
 *
 * This used to be a generic `EmptyState` — a grey spark bubble and two lines
 * that told the reader the same thing twice. A fresh session is not an
 * absence that needs excusing; it is a place, so the place is what it says:
 * the folder it runs in, the branch it sits on.
 *
 * Where a composer is attached the caller passes `hints` and the block names
 * the few keys that are not obvious — `@` to mention a file, `/` for
 * commands, shift-enter for a newline. Peer panes have no composer, so they
 * pass no hints and get a quieter line instead of keys that would not work
 * there.
 */
export function SessionEmpty(props: {
  workspace?: string | null;
  branch?: string | null;
  /** Composer affordances worth naming; undefined marks a pane with no composer. */
  hints?: { mention: boolean; command: boolean };
  /** Fill the composer with a starting prompt; absent on companion panes. */
  onPick?: (text: string) => void;
}) {
  const real = () => realWorkspace(props.workspace);
  const newlineKeys = () => ["Shift", isMacPlatform() ? "Return" : "Enter"] as const;
  const suggestions = [
    { icon: "compass", label: "session.empty.suggest.explain" },
    { icon: "file-diff", label: "session.empty.suggest.changes" },
    { icon: "flask-conical", label: "session.empty.suggest.tests" },
  ] as const;
  return (
    <div
      class="@container flex w-full min-w-0 flex-col items-center text-center"
      role="status"
      aria-live="polite"
    >
      <Show when={props.hints}>
        <img src="/favicon.svg" alt="" class="mb-3 size-11 rounded-xl @max-[320px]:hidden" />
      </Show>
      <p class="max-w-full truncate text-lg font-medium text-foreground @min-[320px]:text-xl" title={real()}>
        {real() ? folderLabel(real()) : t("session.empty.fresh")}
      </p>
      <Show when={real()}>
        {(ws) => (
          <p class="mt-1.5 flex max-w-full items-center gap-1.5 font-mono text-2xs text-muted-foreground @max-[360px]:flex-col">
            <span class="min-w-0 max-w-full truncate" title={ws()}>
              {ws()}
            </span>
            <Show when={props.branch}>
              <span class="shrink-0 text-faint-foreground @max-[360px]:hidden">·</span>
              <span class="inline-flex min-w-0 max-w-full items-center gap-1" title={props.branch ?? undefined}>
                <Icon name="branch" class="size-3 shrink-0" />
                <span class="truncate">{props.branch}</span>
              </span>
            </Show>
          </p>
        )}
      </Show>
      <Show when={props.onPick}>
        <div class="mt-6 flex max-w-full flex-col gap-2 @min-[480px]:flex-row">
          <For each={suggestions}>
            {(item) => (
              <Button
                type="button"
                variant="outline"
                size="sm"
                class="group h-auto min-h-[var(--control-md)] min-w-0 justify-start whitespace-normal rounded-lg bg-card px-3 py-1.5 text-left text-xs font-normal text-foreground/90 hover:border-input"
                onClick={() => props.onPick?.(t(item.label))}
              >
                <Icon
                  name={item.icon}
                  class="size-3.5 shrink-0 text-muted-foreground transition-colors group-hover:text-primary group-focus-visible:text-primary"
                />
                {t(item.label)}
              </Button>
            )}
          </For>
        </div>
      </Show>
      <Show
        when={props.hints}
        fallback={<p class="mt-3 text-xs text-muted-foreground">{t("session.empty.peer")}</p>}
      >
        {(hints) => (
          <div class="mt-4 flex flex-wrap items-center justify-center gap-x-4 gap-y-2 text-2xs text-muted-foreground">
            <Show when={hints().mention}>
              <Hint keys={["@"]}>{t("session.empty.mention")}</Hint>
            </Show>
            <Show when={hints().command}>
              <Hint keys={["/"]}>{t("session.empty.command")}</Hint>
            </Show>
            <Hint keys={newlineKeys()}>{t("session.empty.newline")}</Hint>
          </div>
        )}
      </Show>
    </div>
  );
}

function Hint(props: { keys: readonly string[]; children: JSX.Element }) {
  return (
    <span class="inline-flex items-center gap-1.5">
      <span class="inline-flex items-center gap-1">
        <For each={props.keys}>
          {(key) => (
            <kbd class="inline-flex h-5 min-w-5 items-center justify-center rounded-sm border border-border bg-secondary/50 px-1.5 font-mono text-[11px] leading-none text-foreground/80">
              {key}
            </kbd>
          )}
        </For>
      </span>
      <span>{props.children}</span>
    </span>
  );
}
