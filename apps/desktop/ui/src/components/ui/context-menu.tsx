import { splitProps } from "solid-js";
import { ContextMenu as ContextMenuPrimitive } from "@kobalte/core/context-menu";
import type {
  ContextMenuContentProps,
  ContextMenuGroupLabelProps,
  ContextMenuItemProps,
  ContextMenuSeparatorProps,
  ContextMenuTriggerProps,
} from "@kobalte/core/context-menu";
import type { PolymorphicProps } from "@kobalte/core/polymorphic";
import { cn } from "@/lib/utils";
import { menuStyles } from "./menu-styles";

const ContextMenu = ContextMenuPrimitive;

type TriggerProps = PolymorphicProps<"div", ContextMenuTriggerProps<"div">> & {
  class?: string;
};

/**
 * The element a right-click belongs to. `class="contents"` is the usual
 * answer when the trigger must not grow a box around an already-laid-out row.
 */
function ContextMenuTrigger(props: TriggerProps) {
  const [local, rest] = splitProps(props, ["class"]);
  return <ContextMenuPrimitive.Trigger class={local.class} {...rest} />;
}

type ContentProps = PolymorphicProps<"div", ContextMenuContentProps<"div">> & { class?: string };

function ContextMenuContent(props: ContentProps) {
  const [local, rest] = splitProps(props, ["class"]);
  return (
    <ContextMenuPrimitive.Portal>
      <ContextMenuPrimitive.Content
        class={cn("surface-popover", menuStyles.content, "min-w-48", local.class)}
        {...rest}
      />
    </ContextMenuPrimitive.Portal>
  );
}

type ItemProps = PolymorphicProps<"div", ContextMenuItemProps<"div">> & { class?: string };

function ContextMenuItem(props: ItemProps) {
  const [local, rest] = splitProps(props, ["class"]);
  return (
    <ContextMenuPrimitive.Item
      class={cn(menuStyles.item, local.class)}
      {...rest}
    />
  );
}

type SeparatorProps = PolymorphicProps<"hr", ContextMenuSeparatorProps<"hr">> & { class?: string };

function ContextMenuSeparator(props: SeparatorProps) {
  const [local, rest] = splitProps(props, ["class"]);
  return (
    <ContextMenuPrimitive.Separator
      class={cn(menuStyles.separator, local.class)}
      {...rest}
    />
  );
}

type GroupLabelProps = PolymorphicProps<"div", ContextMenuGroupLabelProps<"div">> & { class?: string };

/** Section heading inside a menu — the stand-in for <optgroup>. */
function ContextMenuGroupLabel(props: GroupLabelProps) {
  const [local, rest] = splitProps(props, ["class"]);
  return (
    <ContextMenuPrimitive.GroupLabel
      class={cn(menuStyles.label, local.class)}
      {...rest}
    />
  );
}

export {
  ContextMenu,
  ContextMenuTrigger,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuPrimitive,
  ContextMenuGroupLabel,
};
