import type { JSX } from "solid-js";
import { Dialog as DialogPrimitive } from "@kobalte/core/dialog";
import { cn } from "@/lib/utils";
import { shellPlatform } from "@/shell";

export function Dialog(props: {
  open: boolean;
  label: string;
  onClose: () => void;
  class?: string;
  children: JSX.Element;
}) {
  return (
    <DialogPrimitive
      open={props.open}
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay
          class={cn(
            "fade-in fixed inset-0 z-50 flex items-center justify-center bg-background/60 px-4 py-8",
            shellPlatform() !== "windows" && "backdrop-blur-[2px]",
          )}
        >
          <DialogPrimitive.Content
            aria-label={props.label}
            class={cn(
              "dialog-pop surface-dialog flex max-h-[88vh] max-w-full flex-col overflow-hidden rounded-xl bg-popover text-popover-foreground",
              props.class,
            )}
          >
            {props.children}
          </DialogPrimitive.Content>
        </DialogPrimitive.Overlay>
      </DialogPrimitive.Portal>
    </DialogPrimitive>
  );
}
