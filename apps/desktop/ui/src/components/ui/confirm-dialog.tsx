import { Dialog as DialogPrimitive } from "@kobalte/core/dialog";
import { Show, type JSX } from "solid-js";
import { Button } from "@/components/ui/button";
import { Icon } from "@/icons";
import { cn } from "@/lib/utils";
import { shellPlatform } from "@/shell";

/**
 * A decision that destroys something the reader cannot get back from this screen.
 *
 * Restarting a plugin, compacting the database, and applying a clean the reader
 * has already previewed stay on the button: those are recoverable, or the
 * preview is the confirmation. This dialog is for the rest — a schedule, a
 * skill's files, a session, a backup — where a second click on a small control
 * is too easy to miss.
 */
export function ConfirmDialog(props: {
  open: boolean;
  title: string;
  description: string;
  confirmLabel: string;
  cancelLabel: string;
  pending?: boolean;
  confirmDisabled?: boolean;
  children?: JSX.Element;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  let cancelEl: HTMLButtonElement | undefined;

  return (
    <DialogPrimitive
      open={props.open}
      onOpenChange={(open) => {
        if (!open && !props.pending) props.onCancel();
      }}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay
          class={cn(
            "fade-in fixed inset-0 z-[60] flex items-center justify-center bg-background/60 px-4",
            shellPlatform() !== "windows" && "backdrop-blur-[2px]",
          )}
        >
          <DialogPrimitive.Content
            aria-label={props.title}
            class="dialog-pop surface-dialog flex max-h-[85vh] w-[27rem] max-w-full flex-col rounded-xl bg-popover p-5 text-popover-foreground"
            onOpenAutoFocus={(event) => {
              event.preventDefault();
              cancelEl?.focus();
            }}
          >
            <div class="flex min-h-0 items-start gap-3 overflow-y-auto overscroll-contain">
              <span class="grid size-8 shrink-0 place-items-center rounded-lg bg-destructive/10 text-destructive" aria-hidden="true">
                <Icon name="alert" class="size-4" />
              </span>
              <div class="min-w-0 pt-1 [overflow-wrap:anywhere]">
                <DialogPrimitive.Title class="text-base font-semibold leading-6 text-foreground">
                  {props.title}
                </DialogPrimitive.Title>
                <DialogPrimitive.Description class="mt-1.5 text-sm leading-6 text-muted-foreground">
                  {props.description}
                </DialogPrimitive.Description>
                <Show when={props.children}>
                  <div class="mt-3">{props.children}</div>
                </Show>
              </div>
            </div>
            <div class="mt-5 flex shrink-0 flex-wrap justify-end gap-2">
              <Button
                ref={(el: HTMLButtonElement) => {
                  cancelEl = el;
                }}
                type="button"
                size="sm"
                variant="outline"
                class="min-w-16"
                disabled={props.pending}
                onClick={() => props.onCancel()}
              >
                {props.cancelLabel}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="destructive"
                class="min-w-16"
                aria-busy={props.pending}
                disabled={props.pending || props.confirmDisabled}
                onClick={() => props.onConfirm()}
              >
                <Show when={props.pending}>
                  <Icon name="loading" class="size-3.5 motion-safe:animate-spin" />
                </Show>
                {props.confirmLabel}
              </Button>
            </div>
          </DialogPrimitive.Content>
        </DialogPrimitive.Overlay>
      </DialogPrimitive.Portal>
    </DialogPrimitive>
  );
}
