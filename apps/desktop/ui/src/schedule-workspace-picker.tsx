import { createMemo, createSignal, createUniqueId, For, Show } from "solid-js";
import { fieldVariants } from "@/components/ui/field";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { TextFieldInput } from "@/components/ui/text-field";
import { Icon } from "@/icons";
import { cn } from "@/lib/utils";
import { t } from "./i18n";

export function ScheduleWorkspacePicker(props: {
  value: string;
  workspaces: string[];
  filter?: boolean;
  id?: string;
  onChange: (value: string) => void;
}) {
  const [open, setOpen] = createSignal(false);
  const [query, setQuery] = createSignal("");
  const [active, setActive] = createSignal(0);
  const listId = createUniqueId();
  let input: HTMLInputElement | undefined;
  const matches = createMemo(() => {
    const q = query().trim().toLocaleLowerCase();
    if (q) return props.workspaces.filter((path) => path.toLocaleLowerCase().includes(q));
    return props.filter ? ["", ...props.workspaces] : props.workspaces;
  });
  const label = (path: string) => path || t(props.filter ? "automation.workspace.all" : "automation.workspacePick");
  const move = (index: number) => {
    setActive(index);
    document.getElementById(`${listId}-${index}`)?.scrollIntoView({ block: "nearest" });
  };
  const pick = (path: string) => {
    if (path !== props.value) props.onChange(path);
    setOpen(false);
  };

  return (
    <Popover modal open={open()} onOpenChange={setOpen} gutter={6} placement="bottom-start">
      <PopoverTrigger
        id={props.id}
        class={cn(
          props.filter
            ? "h-[var(--control-icon-md)] max-w-52 px-1.5 text-xs text-muted-foreground hover:bg-secondary hover:text-foreground"
            : fieldVariants({ size: "sm" }),
          "min-w-0 justify-between gap-1 bg-transparent text-left font-normal",
        )}
        aria-label={t("automation.workspace")}
        title={label(props.value)}
      >
        <span dir="rtl" class="truncate text-left"><bdi dir="ltr">{label(props.value)}</bdi></span>
        <Icon name="chevron" class="size-3 shrink-0 opacity-60" />
      </PopoverTrigger>
      <PopoverContent
        class="flex max-h-80 w-[var(--kb-popper-anchor-width)] min-w-72 max-w-[90vw] flex-col p-0"
        aria-label={t("automation.workspace")}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          setQuery("");
          // Let the enclosing session dialog suspend its focus trap first.
          queueMicrotask(() => {
            input?.focus({ preventScroll: true });
            move(Math.max(0, matches().indexOf(props.value)));
          });
        }}
      >
        <div class="flex shrink-0 items-center gap-2 border-b border-border px-3">
          <Icon name="search" class="size-3.5 shrink-0 text-muted-foreground" />
          <TextFieldInput
            ref={input}
            id={`${listId}-search`}
            bare
            size="sm"
            type="search"
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={matches().length ? `${listId}-${active()}` : undefined}
            placeholder={t("automation.workspaceSearch")}
            aria-label={t("automation.workspaceSearch")}
            onInput={(event) => {
              setQuery(event.currentTarget.value);
              move(0);
            }}
            onKeyDown={(event) => {
              if (event.isComposing || !matches().length) return;
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                const count = matches().length;
                move((active() + (event.key === "ArrowDown" ? 1 : -1) + count) % count);
              } else if (event.key === "Enter") {
                event.preventDefault();
                const path = matches()[active()];
                if (path !== undefined) pick(path);
              }
            }}
          />
        </div>
        <div id={listId} role="listbox" aria-label={t("automation.workspace")} class="min-h-0 overflow-y-auto p-1">
          <For each={matches()} fallback={
            <p class="px-2 py-5 text-center text-xs text-muted-foreground">{t("automation.workspaceNoMatch")}</p>
          }>
            {(path, index) => (
              <div
                id={`${listId}-${index()}`}
                role="option"
                aria-selected={path === props.value}
                class={cn(
                  "flex cursor-pointer items-center gap-2 rounded-md p-2 text-xs",
                  active() === index() && "bg-accent",
                )}
                onPointerMove={() => setActive(index())}
                onClick={() => pick(path)}
              >
                <span dir="rtl" class="min-w-0 flex-1 truncate text-left" title={path}>
                  <bdi dir="ltr">{label(path)}</bdi>
                </span>
                <Show when={path === props.value}><Icon name="check" class="size-3.5 shrink-0" /></Show>
              </div>
            )}
          </For>
        </div>
      </PopoverContent>
    </Popover>
  );
}
