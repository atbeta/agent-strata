import { createEffect, createSignal, For, on, onCleanup, Show } from "solid-js";
import { Icon } from "./icons";
import { Tip } from "./tip";
import { copyText } from "./clipboard";
import { Button } from "./components/ui/button";
import { stamp, shortStamp, t } from "./i18n";
import { assistantMessageDetails, type AssistantMessageData } from "./message-details";

/**
 * The small copy/edit/revert/fork row under a transcript message. The footer
 * keeps its h-7 box whether or not the buttons are currently visible, so a
 * message finishing or a pointer arriving never shifts the content above it.
 * `disabled` hides the controls while reserving that space — used while the
 * message is still streaming.
 */
export function MessageActions(props: {
  text: string;
  align: "start" | "end";
  details?: AssistantMessageData;
  onEdit?: () => void;
  onRevert?: () => void;
  onFork?: () => void;
  /** Take a message back out of a running session's queue. */
  onCancel?: () => void;
  disabled?: boolean;
  /** ISO timestamp of the message; shown at the row's end when set. */
  time?: string;
  /** Keep the buttons on screen instead of revealing them on hover —
      assistant replies, where copy and stats are read at a glance. */
  persistent?: boolean;
}) {
  const [copied, setCopied] = createSignal(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let alive = true;
  /**
   * Each copy and each text change bumps this. A stale writeText resolving
   * late — or a timer scheduled by an older copy — sees a token that is no
   * longer current and must not touch the feedback for the new text.
   */
  let token = 0;
  const invalidate = () => {
    token++;
    clearTimeout(timer);
    setCopied(false);
  };
  onCleanup(() => {
    alive = false;
    invalidate();
  });
  createEffect(on(() => props.text, invalidate));

  const copy = async () => {
    const mine = ++token;
    clearTimeout(timer);
    setCopied(false);
    // Falls back to execCommand when the async API is absent or rejects; a
    // failed copy leaves the label in place either way.
    if (!(await copyText(props.text))) return;
    if (!alive || mine !== token) return;
    setCopied(true);
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (alive && mine === token) setCopied(false);
    }, 2000);
  };

  const details = () => assistantMessageDetails(props.details);
  /**
   * One chip per action, not one box holding them.
   *
   * They used to share a bordered tray, which made a copy button and a stats
   * button read as one control — and a tray over body text is a heavy thing to
   * put there. Each button floats on its own with the lightest shadow the set
   * has; the distance between them is what groups them.
   */
  const btn = "size-5 rounded-md bg-card/95 text-muted-foreground shadow-sm";
  const quiet = "size-5 rounded-md text-muted-foreground hover:bg-secondary hover:text-foreground";
  return (
    <div
      class={`message-actions mt-1 flex items-center gap-1.5 ${
        props.align === "end" ? "h-5 justify-end" : "h-7 justify-start"
      }`}
      data-copied={copied() || undefined}
    >
      <Show when={!props.disabled}>
        <div class={props.persistent ? "flex items-center gap-1.5" : "message-actions-tools flex items-center gap-1.5"}>
          <Show when={props.text.trim()}>
            <Tip label={copied() ? t("message.copied") : t("message.copy")}>
              <Button
                type="button"
                variant="ghost"
                size="icon-2xs"
                class={props.persistent ? quiet : btn}
                aria-label={copied() ? t("message.copied") : t("message.copy")}
                onClick={copy}
              >
                <Icon
                  name={copied() ? "check" : "copy"}
                  class={`${props.persistent ? "size-3.5" : "size-3"} ${copied() ? "text-status-active" : ""}`}
                />
              </Button>
            </Tip>
          </Show>
          <Show when={details().length > 0}>
            <Tip
              label={t("message.details")}
              content={() => (
                <div class="w-72">
                  <div class="mb-2 text-xs font-medium text-foreground">{t("message.details")}</div>
                  <div class="grid grid-cols-[minmax(0,1fr)_minmax(0,1.6fr)] gap-x-4 gap-y-1.5">
                    <For each={details()}>
                      {(row) => (
                        <>
                          <span class="text-2xs text-muted-foreground">{row.label}</span>
                          <span class="min-w-0 break-words text-right font-mono text-2xs tabular-nums" title={row.value}>
                            {row.value}
                          </span>
                        </>
                      )}
                    </For>
                  </div>
                </div>
              )}
            >
              <Button
                type="button"
                variant="ghost"
                size="icon-2xs"
                class={props.persistent ? quiet : btn}
                aria-label={t("message.details")}
              >
                <Icon name="stats" class={props.persistent ? "size-3.5" : "size-3"} />
              </Button>
            </Tip>
          </Show>
          <Show when={props.onEdit}>
            {(edit) => (
              <Tip label={t("message.edit")}>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-2xs"
                  class={props.persistent ? quiet : btn}
                  aria-label={t("message.edit")}
                  onClick={() => edit()()}
                >
                  <Icon name="pencil" class={props.persistent ? "size-3.5" : "size-3"} />
                </Button>
              </Tip>
            )}
          </Show>
          <Show when={props.onCancel}>
            {(cancel) => (
              <Tip label={t("message.queued.cancel")}>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-2xs"
                  class={props.persistent ? quiet : btn}
                  aria-label={t("message.queued.cancel")}
                  onClick={() => cancel()()}
                >
                  <Icon name="x" class={props.persistent ? "size-3.5" : "size-3"} />
                </Button>
              </Tip>
            )}
          </Show>
          <Show when={props.onRevert}>
            {(revert) => (
              <Tip label={t("message.revert")}>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-2xs"
                  class={props.persistent ? quiet : btn}
                  aria-label={t("message.revert")}
                  onClick={() => revert()()}
                >
                  <Icon name="undo" class={props.persistent ? "size-3.5" : "size-3"} />
                </Button>
              </Tip>
            )}
          </Show>
          <Show when={props.onFork}>
            {(fork) => (
              <Tip label={t("message.fork")}>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-2xs"
                  class={props.persistent ? quiet : btn}
                  aria-label={t("message.fork")}
                  onClick={() => fork()()}
                >
                  <Icon name="fork" class={props.persistent ? "size-3.5" : "size-3"} />
                </Button>
              </Tip>
            )}
          </Show>
        </div>
        <Show when={props.time}>
          {(time) => (
            <time
              datetime={time()}
              title={stamp(time())}
              class="ml-1 shrink-0 text-2xs tabular-nums text-faint-foreground"
            >
              {shortStamp(time())}
            </time>
          )}
        </Show>
      </Show>
    </div>
  );
}
