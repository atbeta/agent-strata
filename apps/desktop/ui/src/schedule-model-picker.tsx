import { createMemo, createSignal, For, Show } from "solid-js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { fieldVariants } from "@/components/ui/field";
import { TextFieldInput } from "@/components/ui/text-field";
import { Icon } from "@/icons";
import { cn } from "@/lib/utils";
import type { OptionsResponse } from "./api";

type ModelChoice = OptionsResponse["models"][number];
import { t } from "./i18n";
import { ProviderIcon } from "./provider-icon";
import { hiddenProviders, modelDisplayName, visibleModels } from "./provider-visibility";

const VISIBLE_LIMIT = 60;

export function ScheduleModelPicker(props: {
  value: string;
  models: ModelChoice[];
  onChange: (value: string) => void;
}) {
  const [open, setOpen] = createSignal(false);
  const [query, setQuery] = createSignal("");

  const available = createMemo(() => {
    const shown = visibleModels(props.models, hiddenProviders());
    const cur = props.value;
    if (!cur || shown.some((m) => `${m.providerID}/${m.modelID}` === cur)) return shown;
    const slash = cur.indexOf("/");
    if (slash <= 0 || slash === cur.length - 1) return shown;
    return [
      {
        providerID: cur.slice(0, slash),
        modelID: cur.slice(slash + 1),
        name: cur.slice(slash + 1),
      },
      ...shown,
    ];
  });

  const matches = createMemo(() => {
    const needle = query().trim().toLocaleLowerCase();
    if (!needle) return available();
    return available().filter((m) =>
      `${m.name}\n${m.providerID}/${m.modelID}`.toLocaleLowerCase().includes(needle),
    );
  });

  const visible = () => matches().slice(0, VISIBLE_LIMIT);
  const current = () => available().find((m) => `${m.providerID}/${m.modelID}` === props.value);
  const currentLabel = () =>
    !props.value
      ? t("schedule.panel.modelDefault")
      : current()
        ? `${modelDisplayName(current()!)} · ${current()!.providerID}`
        : props.value;

  return (
    <DropdownMenu
      open={open()}
      onOpenChange={(next) => {
        setOpen(next);
        setQuery("");
      }}
      gutter={6}
    >
      <DropdownMenuTrigger
        class={cn(
          fieldVariants({ size: "sm" }),
          "flex items-center justify-between gap-2 bg-transparent text-left font-normal",
        )}
        aria-label={t("schedule.panel.model")}
      >
        <span class={cn("min-w-0 flex-1 truncate", !props.value && "text-muted-foreground")}>
          {currentLabel()}
        </span>
        <Icon name="chevron" class="size-3.5 shrink-0 text-muted-foreground" />
      </DropdownMenuTrigger>
      <DropdownMenuContent class="flex max-h-96 w-[var(--kb-popper-anchor-width)] min-w-64 flex-col p-0">
        <div class="shrink-0 border-b border-border p-2">
          <TextFieldInput
            type="search"
            size="xs"
            value={query()}
            placeholder={t("schedule.panel.modelSearch")}
            aria-label={t("schedule.panel.modelSearch")}
            onInput={(event) => setQuery(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                setQuery("");
                return;
              }
              event.stopPropagation();
            }}
            onPointerDown={(event) => event.stopPropagation()}
          />
        </div>
        <div class="min-h-0 flex-1 overflow-y-auto p-1">
          <Show when={!query().trim()}>
            <DropdownMenuItem
              onSelect={() => props.onChange("")}
              class="items-center justify-between gap-3 py-2"
            >
              <span class="min-w-0 flex-1">
                <span class="block truncate text-xs text-foreground">
                  {t("schedule.panel.modelDefault")}
                </span>
                <span class="mt-0.5 block truncate text-2xs text-muted-foreground">
                  {t("schedule.panel.modelDefaultHint")}
                </span>
              </span>
              <Show when={!props.value}>
                <Icon name="check" class="size-3.5 shrink-0 text-foreground" />
              </Show>
            </DropdownMenuItem>
          </Show>
          <For each={visible()}>
            {(option) => {
              const id = `${option.providerID}/${option.modelID}`;
              const label = () => modelDisplayName(option);
              return (
                <DropdownMenuItem
                  onSelect={() => props.onChange(id)}
                  class="items-start justify-between gap-3 py-2"
                >
                  <span class="flex min-w-0 flex-1 items-start gap-2">
                    <ProviderIcon provider={option.providerID} class="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                    <span class="min-w-0 flex-1">
                      <span class="block truncate text-xs text-foreground" title={label()}>
                        {label()}
                      </span>
                      <span class="mt-0.5 block truncate font-mono text-2xs text-muted-foreground">
                        {id}
                      </span>
                    </span>
                  </span>
                  <Show when={id === props.value}>
                    <Icon name="check" class="mt-0.5 size-3.5 shrink-0 text-foreground" />
                  </Show>
                </DropdownMenuItem>
              );
            }}
          </For>
          <Show when={query().trim() && matches().length === 0}>
            <p class="px-2 py-6 text-center text-xs text-muted-foreground">
              {t("schedule.panel.modelNoMatch")}
            </p>
          </Show>
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
