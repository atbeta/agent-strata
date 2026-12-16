import { createMemo, createSignal, createUniqueId, For, Show } from "solid-js";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { TextFieldInput } from "@/components/ui/text-field";
import { Icon } from "@/icons";
import { cn } from "@/lib/utils";
import { projectName } from "./fleet";
import { t } from "./i18n";

interface ScopeOption {
  value: string;
  current?: boolean;
}

export function SearchWorkspacePicker(props: {
  value: string;
  workspaces: readonly string[];
  currentWorkspace?: string;
  onChange: (value: string) => void;
}) {
  const [open, setOpen] = createSignal(false);
  const [query, setQuery] = createSignal("");
  const [active, setActive] = createSignal(0);
  const listId = createUniqueId();
  let input: HTMLInputElement | undefined;
  const options = createMemo<ScopeOption[]>(() => {
    const all: ScopeOption[] = [{ value: "" }];
    if (props.currentWorkspace) all.push({ value: props.currentWorkspace, current: true });
    for (const value of props.workspaces) {
      if (value && value !== props.currentWorkspace) all.push({ value });
    }
    const q = query().trim().toLocaleLowerCase();
    if (!q) return all;
    return all.filter((option) =>
      `${option.value} ${option.current ? t("search.scope.current") : ""}`.toLocaleLowerCase().includes(q),
    );
  });
  const label = (option: ScopeOption) =>
    !option.value ? t("search.scope.all") : option.current ? t("search.scope.current") : projectName(option.value);
  const move = (index: number) => {
    setActive(index);
    document.getElementById(`${listId}-${index}`)?.scrollIntoView({ block: "nearest" });
  };
  const pick = (option: ScopeOption) => {
    if (option.value !== props.value) props.onChange(option.value);
    setOpen(false);
  };

  return (
    <Popover modal open={open()} onOpenChange={setOpen} gutter={6} placement="bottom-end">
      <PopoverTrigger
        class="h-7 max-w-44 shrink-0 justify-between gap-1 rounded-md px-2 text-xs text-muted-foreground hover:bg-secondary hover:text-foreground"
        aria-label={t("search.scope.all")}
        title={props.value || t("search.scope.all")}
      >
        <span class="min-w-0 truncate">{props.value ? projectName(props.value) : t("search.scope.all")}</span>
        <Icon name="chevron" class="size-3 shrink-0 opacity-60" />
      </PopoverTrigger>
      <PopoverContent
        class="flex max-h-80 w-72 max-w-[90vw] flex-col p-0"
        aria-label={t("search.scope.all")}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          setQuery("");
          queueMicrotask(() => {
            input?.focus({ preventScroll: true });
            move(Math.max(0, options().findIndex((option) => option.value === props.value)));
          });
        }}
      >
        <div class="flex shrink-0 items-center gap-2 border-b border-border px-3">
          <Icon name="search" class="size-3.5 shrink-0 text-muted-foreground" />
          <TextFieldInput
            ref={input}
            bare
            size="sm"
            type="search"
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={options().length ? `${listId}-${active()}` : undefined}
            placeholder={t("search.scope.search")}
            aria-label={t("search.scope.search")}
            onInput={(event) => {
              setQuery(event.currentTarget.value);
              move(0);
            }}
            onKeyDown={(event) => {
              if (event.isComposing || !options().length) return;
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                const count = options().length;
                move((active() + (event.key === "ArrowDown" ? 1 : -1) + count) % count);
              } else if (event.key === "Enter") {
                event.preventDefault();
                const option = options()[active()];
                if (option) pick(option);
              }
            }}
          />
        </div>
        <div id={listId} role="listbox" aria-label={t("search.scope.all")} class="min-h-0 overflow-y-auto p-1">
          <For each={options()} fallback={
            <p class="px-2 py-5 text-center text-xs text-muted-foreground">{t("search.scope.empty")}</p>
          }>
            {(option, index) => (
              <>
                <Show when={!query() && index() === (props.currentWorkspace ? 2 : 1)}>
                  <div class="mx-1 my-1 border-t border-border" />
                </Show>
                <div
                  id={`${listId}-${index()}`}
                  role="option"
                  aria-selected={option.value === props.value}
                  class={cn(
                    "flex cursor-pointer items-center gap-2 rounded-md p-2 text-xs",
                    active() === index() && "bg-accent",
                  )}
                  onPointerMove={() => setActive(index())}
                  onClick={() => pick(option)}
                >
                  <span class="min-w-0 flex-1">
                    <span class="block truncate">{label(option)}</span>
                    <Show when={option.value}>
                      <span dir="rtl" class="block truncate text-left text-2xs text-muted-foreground" title={option.value}>
                        <bdi dir="ltr">{option.value}</bdi>
                      </span>
                    </Show>
                  </span>
                  <Show when={option.value === props.value}><Icon name="check" class="size-3.5 shrink-0" /></Show>
                </div>
              </>
            )}
          </For>
        </div>
      </PopoverContent>
    </Popover>
  );
}
