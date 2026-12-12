import { splitProps } from "solid-js";
import { DropdownMenu as DropdownMenuPrimitive } from "@kobalte/core/dropdown-menu";
import type {
  DropdownMenuContentProps,
  DropdownMenuGroupLabelProps,
  DropdownMenuItemProps,
  DropdownMenuSeparatorProps,
  DropdownMenuSubContentProps,
  DropdownMenuSubTriggerProps,
  DropdownMenuTriggerProps,
} from "@kobalte/core/dropdown-menu";
import type { PolymorphicProps } from "@kobalte/core/polymorphic";
import { cn } from "@/lib/utils";
import { menuStyles } from "./menu-styles";
import { buttonVariants, type ButtonProps } from "./button";

const DropdownMenu = DropdownMenuPrimitive;

type TriggerProps = PolymorphicProps<"button", DropdownMenuTriggerProps<"button">> & {
  class?: string;
  variant?: ButtonProps["variant"];
  size?: ButtonProps["size"];
};

function DropdownMenuTrigger(props: TriggerProps) {
  const [local, rest] = splitProps(props, ["class", "variant", "size"]);
  return (
    <DropdownMenuPrimitive.Trigger
      class={cn(
        "inline-flex items-center justify-center rounded-md text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40",
        // A trigger is an icon button unless told otherwise. Without the
        // fallback, passing only `size` picked `buttonVariants`'s default
        // variant and painted a filled primary button.
        (local.variant || local.size) &&
          buttonVariants({ variant: local.variant ?? "icon", size: local.size }),
        local.class,
      )}
      {...rest}
    />
  );
}

type ContentProps = PolymorphicProps<"div", DropdownMenuContentProps<"div">> & { class?: string };

function DropdownMenuContent(props: ContentProps) {
  const [local, rest] = splitProps(props, ["class"]);
  return (
    <DropdownMenuPrimitive.Portal>
      <DropdownMenuPrimitive.Content
        class={cn("surface-popover", menuStyles.content, "min-w-48", local.class)}
        {...rest}
      />
    </DropdownMenuPrimitive.Portal>
  );
}

type ItemProps = PolymorphicProps<"div", DropdownMenuItemProps<"div">> & { class?: string };

function DropdownMenuItem(props: ItemProps) {
  const [local, rest] = splitProps(props, ["class"]);
  return (
    <DropdownMenuPrimitive.Item
      class={cn(menuStyles.item, local.class)}
      {...rest}
    />
  );
}

type SeparatorProps = PolymorphicProps<"hr", DropdownMenuSeparatorProps<"hr">> & { class?: string };

function DropdownMenuSeparator(props: SeparatorProps) {
  const [local, rest] = splitProps(props, ["class"]);
  return (
    <DropdownMenuPrimitive.Separator
      class={cn(menuStyles.separator, local.class)}
      {...rest}
    />
  );
}

type GroupLabelProps = PolymorphicProps<"div", DropdownMenuGroupLabelProps<"div">> & { class?: string };

/** Section heading inside a menu — the stand-in for <optgroup>. */
function DropdownMenuGroupLabel(props: GroupLabelProps) {
  const [local, rest] = splitProps(props, ["class"]);
  return (
    <DropdownMenuPrimitive.GroupLabel
      class={cn(menuStyles.label, local.class)}
      {...rest}
    />
  );
}

/**
 * A row that opens another menu beside it.
 *
 * The submenu is its own portal, so it can sit over the window edge the parent
 * menu is pinned against. The trigger is a menu item like any other — the
 * reader reaches it with the same arrow keys and the same Enter.
 */
const DropdownMenuSub = DropdownMenuPrimitive.Sub;

type SubTriggerProps = PolymorphicProps<"div", DropdownMenuSubTriggerProps<"div">> & { class?: string };

function DropdownMenuSubTrigger(props: SubTriggerProps) {
  const [local, rest] = splitProps(props, ["class"]);
  return (
    <DropdownMenuPrimitive.SubTrigger
      class={cn(menuStyles.item, local.class)}
      {...rest}
    />
  );
}

type SubContentProps = PolymorphicProps<"div", DropdownMenuSubContentProps<"div">> & { class?: string };

function DropdownMenuSubContent(props: SubContentProps) {
  const [local, rest] = splitProps(props, ["class"]);
  return (
    <DropdownMenuPrimitive.Portal>
      <DropdownMenuPrimitive.SubContent
        class={cn("surface-popover", menuStyles.content, "min-w-36", local.class)}
        {...rest}
      />
    </DropdownMenuPrimitive.Portal>
  );
}

export {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuPrimitive,
  DropdownMenuGroupLabel,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent,
};
