// The reader's side of the memory store.
//
// The agent writes these; the reader decides which of them are still true.
// Everything the agent remembered is visible here, with a switch that keeps an
// entry without injecting it, an editor, and a way to forget it entirely.
//
// The point of the page is trust: a memory the reader cannot see is a memory
// they cannot correct, and a stale one is worse than none.

import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { fieldVariants } from "@/components/ui/field";
import { MiniTabs } from "@/components/ui/mini-tabs";
import { Switch } from "@/components/ui/switch";
import { TextFieldInput } from "@/components/ui/text-field";
import { cn } from "@/lib/utils";
import { explain } from "./errors";
import { t } from "./i18n";
import { Icon } from "./icons";
import {
  createMemory,
  deleteMemory,
  forgetMemories,
  listMemories,
  listMemoryWorkspaces,
  updateMemory,
  type MemoryEntry,
  type MemoryScope,
  type MemoryWorkspace,
} from "./memory-api";
import { registryVersion } from "./plugin-registry";
import { relativeTimeText } from "./schedule-format";
import { Card } from "./settings-blocks";
import { Tip } from "./tip";

const GLOBAL = "global";
/**
 * A row of scopes is a switch you can see. Past this many it stops fitting the
 * card and becomes a list you open: the current scope stays on the button,
 * and the rest are a scrolling menu that names the directory and its path.
 */
const SCOPES_ON_A_ROW = 4;

/** Approximate characters one enabled entry contributes to the prompt. */
function renderedChars(entry: MemoryEntry): number {
  const keyPart = entry.key ? ` (${entry.key})` : "";
  return `- [${entry.id}]${keyPart} ${entry.text}`.length;
}

function updatedLabel(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  return relativeTimeText(ts);
}

function sortNewestFirst(rows: MemoryEntry[]): MemoryEntry[] {
  return rows
    .map((entry, index) => ({
      entry,
      index,
      ts: Number.isFinite(Date.parse(entry.updated_at)) ? Date.parse(entry.updated_at) : 0,
    }))
    .sort((a, b) => (b.ts !== a.ts ? b.ts - a.ts : b.index - a.index))
    .map((item) => item.entry);
}

export function MemorySettings(props: { disabled?: boolean; onEnable?: () => void }) {
  const [workspaces, setWorkspaces] = createSignal<MemoryWorkspace[]>([]);
  const [scope, setScope] = createSignal<string>(GLOBAL);
  const [entries, setEntries] = createSignal<MemoryEntry[]>([]);
  const [query, setQuery] = createSignal("");
  const [error, setError] = createSignal("");
  const [loading, setLoading] = createSignal(true);
  const [loadError, setLoadError] = createSignal("");
  const [workspaceError, setWorkspaceError] = createSignal("");
  const [busy, setBusy] = createSignal("");
  const [editing, setEditing] = createSignal("");
  const [draft, setDraft] = createSignal("");
  const [draftKey, setDraftKey] = createSignal("");
  const [adding, setAdding] = createSignal(false);
  const [newText, setNewText] = createSignal("");
  const [newKey, setNewKey] = createSignal("");
  const [forgetting, setForgetting] = createSignal<MemoryEntry | undefined>();
  /** Whether the reader asked to forget every entry in the scope on screen. */
  const [clearing, setClearing] = createSignal<"" | MemoryScope>("");
  /** Counts the reads, so a slow one cannot land on a scope nobody is on. */
  let loadToken = 0;
  /** Counts the workspace reads, so a slow one cannot land on a plugin that was turned off. */
  let workspaceToken = 0;
  /** Counts scope resets, so a slow write cannot land on a scope nobody is on. */
  let generation = 0;

  /** Where the page is looking: everywhere, or one workspace. */
  const target = (): { scope: MemoryScope; workspace?: string } => {
    const id = scope();
    return id === GLOBAL ? { scope: "global" } : { scope: "workspace", workspace: id };
  };
  const ready = () => !props.disabled && !loading() && !loadError();
  const scopeName = () =>
    scope() === GLOBAL
      ? t("plugin.memory.scope.global")
      : workspaces().find((workspace) => workspace.key === scope())?.path || scope();

  const label = (path: string): string => {
    const parts = path.split(/[\\/]/).filter(Boolean);
    return parts[parts.length - 1] ?? path;
  };

  // The global scope is not a directory, so it carries no path: the detail
  // is the one field a scope may be without.
  const options = (): { id: string; label: string; detail?: string }[] => [
    { id: GLOBAL, label: t("plugin.memory.scope.global") },
    ...workspaces().map((workspace) => ({
      id: workspace.key,
      label: label(workspace.path),
      detail: workspace.path,
    })),
  ];

  const ordered = createMemo(() => sortNewestFirst(entries()));
  const filtered = createMemo(() => {
    const q = query().trim().toLowerCase();
    if (!q) return ordered();
    const tokens = q.split(/\s+/).filter(Boolean);
    return ordered().filter((entry) => {
      const haystack = `${entry.text}\n${entry.key ?? ""}`.toLowerCase();
      if (haystack.includes(q)) return true;
      return tokens.length > 1 && tokens.every((token) => haystack.includes(token));
    });
  });

  const stats = createMemo(() => {
    const rows = entries();
    let enabled = 0;
    let chars = 0;
    for (const entry of rows) {
      if (!entry.enabled) continue;
      enabled += 1;
      chars += renderedChars(entry);
    }
    return { total: rows.length, enabled, chars };
  });

  const resetForScope = () => {
    generation += 1;
    setEntries([]);
    setQuery("");
    setError("");
    setLoadError("");
    setEditing("");
    setDraft("");
    setDraftKey("");
    setAdding(false);
    setNewText("");
    setNewKey("");
    setForgetting(undefined);
    setClearing("");
  };

  const selectScope = (id: string) => {
    if (id === scope()) return;
    if (busy() || forgetting() || clearing()) return;
    resetForScope();
    setScope(id);
  };

  const load = async () => {
    const where = target();
    const token = ++loadToken;
    setLoading(true);
    setLoadError("");
    setForgetting(undefined);
    setClearing("");
    try {
      const list = await listMemories(where.scope, where.workspace);
      // A slow read for the scope the reader just left must not land on the
      // scope they are looking at now.
      if (token !== loadToken) return;
      setEntries(list);
    } catch (reason) {
      if (token !== loadToken) return;
      setEntries([]);
      setLoadError(explain(reason, "error.memoryRead"));
    } finally {
      if (token === loadToken) setLoading(false);
    }
  };

  // The workspaces come from the plugin, so they can only be read while it is
  // running — and the reader may turn it on from this very page. Reading them
  // once on mount would leave a page that was opened while the plugin was off
  // showing nothing but the Global tab, with the workspace memories unreachable
  // until it was reopened.
  const loadWorkspaces = async () => {
    const token = ++workspaceToken;
    if (props.disabled) return;
    setWorkspaceError("");
    try {
      const rows = await listMemoryWorkspaces();
      if (token !== workspaceToken) return;
      setWorkspaces(rows);
    } catch (reason) {
      if (token !== workspaceToken) return;
      setWorkspaces([]);
      setWorkspaceError(explain(reason, "error.memoryWorkspaces"));
    }
  };

  createEffect(() => {
    // Every run of this effect invalidates the request before it, so a reply
    // that arrives after the plugin was turned off cannot paint an error on a
    // page that says the plugin is not running.
    if (props.disabled) {
      workspaceToken += 1;
      setWorkspaces([]);
      setWorkspaceError("");
      setScope(GLOBAL);
      return;
    }
    void loadWorkspaces();
  });

  // The scope decides which file is read, and a plugin restart changes what is
  // in it — so both are reasons to read again.
  createEffect(() => {
    scope();
    registryVersion();
    if (props.disabled) {
      // The plugin answers no route now, so a read still in flight will fail.
      // It must not fail into a page that is telling the reader the plugin is
      // not running.
      loadToken += 1;
      setLoading(false);
      resetForScope();
      return;
    }
    void load();
  });

  const upsertLocal = (entry: MemoryEntry) =>
    setEntries((rows) => {
      const exists = rows.some((row) => row.id === entry.id);
      return exists ? rows.map((row) => (row.id === entry.id ? entry : row)) : [...rows, entry];
    });

  const toggle = async (entry: MemoryEntry, enabled: boolean) => {
    if (busy() || !ready()) return;
    const started = generation;
    const where = target();
    setBusy(entry.id);
    setError("");
    try {
      const updated = await updateMemory(where.scope, where.workspace, entry.id, { enabled });
      if (started !== generation) return;
      upsertLocal(updated);
    } catch (reason) {
      if (started !== generation) return;
      setError(explain(reason, "error.memorySave"));
    } finally {
      setBusy("");
    }
  };

  const startEdit = (entry: MemoryEntry) => {
    setAdding(false);
    setEditing(entry.id);
    setDraft(entry.text);
    setDraftKey(entry.key ?? "");
    setError("");
  };

  const cancelEdit = () => {
    setEditing("");
    setDraft("");
    setDraftKey("");
  };

  const save = async (entry: MemoryEntry) => {
    if (busy() || !ready()) return;
    const started = generation;
    const where = target();
    const text = draft().trim();
    if (!text) return;
    const key = draftKey().trim();
    const keyChanged = key !== (entry.key ?? "");
    setBusy(entry.id);
    setError("");
    try {
      const updated = await updateMemory(where.scope, where.workspace, entry.id, {
        text,
        ...(keyChanged ? { key } : {}),
      });
      if (started !== generation) return;
      upsertLocal(updated);
      cancelEdit();
    } catch (reason) {
      if (started !== generation) return;
      setError(explain(reason, "error.memorySave"));
    } finally {
      setBusy("");
    }
  };

  const startAdd = () => {
    cancelEdit();
    setAdding(true);
    setError("");
  };

  const cancelAdd = () => {
    setAdding(false);
    setNewText("");
    setNewKey("");
  };

  const add = async () => {
    if (busy() || !ready()) return;
    const started = generation;
    const where = target();
    const text = newText().trim();
    if (!text) return;
    const key = newKey().trim();
    setBusy("add");
    setError("");
    try {
      const entry = await createMemory(where.scope, where.workspace, text, key || undefined);
      if (started !== generation) return;
      upsertLocal(entry);
      cancelAdd();
    } catch (reason) {
      if (started !== generation) return;
      setError(explain(reason, "error.memorySave"));
    } finally {
      setBusy("");
    }
  };

  const forget = async (entry: MemoryEntry) => {
    if (busy() || !ready()) return;
    const started = generation;
    const where = target();
    setBusy(entry.id);
    setError("");
    try {
      await deleteMemory(where.scope, where.workspace, entry.id);
      if (started !== generation) return;
      setEntries((rows) => rows.filter((row) => row.id !== entry.id));
      if (editing() === entry.id) cancelEdit();
      setForgetting(undefined);
    } catch (reason) {
      if (started !== generation) return;
      setError(explain(reason, "error.memoryDelete"));
      setForgetting(undefined);
    } finally {
      setBusy("");
    }
  };

  /**
   * Forget every entry in the scope on screen.
   *
   * The file is emptied, not deleted, so the reader's own data directory
   * keeps its shape; what is gone is what the agent remembered.
   */
  const clear = async (which: "" | MemoryScope) => {
    if (!which || busy() || !ready()) return;
    const started = generation;
    const where = target();
    setBusy("clear");
    setError("");
    try {
      await forgetMemories(which, which === "workspace" ? where.workspace : undefined);
      if (started !== generation) return;
      setEntries([]);
      setQuery("");
      cancelEdit();
      setClearing("");
    } catch (reason) {
      if (started !== generation) return;
      setError(explain(reason, "error.memoryDelete"));
      setClearing("");
    } finally {
      setBusy("");
    }
  };

  const handleTextareaKey = (event: KeyboardEvent, onSubmit: () => void, onCancel: () => void) => {
    if (event.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      onCancel();
      return;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      onSubmit();
    }
  };

  const handleKeyFieldKey = (event: KeyboardEvent, onSubmit: () => void, onCancel: () => void) => {
    if (event.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      onCancel();
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      onSubmit();
    }
  };

  return (
    <section>
      <div class="mb-2.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <div class="flex min-w-0 items-baseline gap-2">
          <h4 class="text-xs font-medium text-foreground">{t("plugin.memory.title")}</h4>
          <Show when={ready() && stats().total > 0}>
            <span class="text-2xs tabular-nums text-muted-foreground">
              {stats().enabled}/{stats().total}
            </span>
          </Show>
        </div>

        <div class="flex max-w-full flex-wrap items-center gap-2">
          <div class="min-w-0 max-w-full" inert={!!busy()}>
            <Show
              when={options().length > SCOPES_ON_A_ROW}
              fallback={
                <MiniTabs
                  value={scope()}
                  options={options().map((option) => ({ ...option, title: option.detail }))}
                  onChange={selectScope}
                  label={t("plugin.memory.scope.label")}
                  class="max-w-full flex-wrap"
                />
              }
            >
              <ScopeMenu value={scope()} options={options()} onChange={selectScope} />
            </Show>
          </div>
          <Show when={ready() && !adding()}>
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={!!busy()}
              onClick={startAdd}
            >
              <Icon name="plus" class="size-3" />
              {t("plugin.memory.add")}
            </Button>
          </Show>
        </div>
      </div>

      <Card class="overflow-hidden px-0">
        {/* A disabled plugin answers no route. Saying so is better than a list
            that fails to load, and better than silence: the reader has to know
            that the memories are still there and still theirs. */}
        <Show when={props.disabled}>
          <div class="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
            <p class="text-xs leading-5 text-muted-foreground">{t("plugin.memory.disabled")}</p>
            <Show when={props.onEnable}>
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => props.onEnable?.()}
              >
                {t("plugin.memory.enableAgain")}
              </Button>
            </Show>
          </div>
        </Show>

        <Show when={!props.disabled && loading()}>
          <p role="status" class="px-4 py-3.5 text-xs text-muted-foreground">
            {t("plugin.memory.loading")}
          </p>
        </Show>

        <Show when={!props.disabled && loadError()}>
          {(message) => (
            <div role="alert" class="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-xs text-destructive">
              <span>{message()}</span>
              <Button type="button" size="xs" variant="outline" onClick={() => void load()}>
                {t("common.retry")}
              </Button>
            </div>
          )}
        </Show>

        <Show when={!props.disabled && workspaceError()}>
          {(message) => (
            <div role="alert" class="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-2xs text-destructive">
              <span>{message()}</span>
              <Button type="button" size="xs" variant="outline" onClick={() => void loadWorkspaces()}>
                {t("common.retry")}
              </Button>
            </div>
          )}
        </Show>

        <Show when={ready() && adding()}>
          <div class="bg-secondary/25 px-4 py-3">
            <textarea
              rows={2}
              value={newText()}
              placeholder={t("plugin.memory.placeholder")}
              aria-label={t("plugin.memory.add")}
              class={cn(
                fieldVariants({ size: "sm" }),
                "h-auto min-h-[3.5rem] resize-y py-1.5 text-xs leading-5",
              )}
              onInput={(event) => setNewText(event.currentTarget.value)}
              onKeyDown={(event) => handleTextareaKey(event, () => void add(), cancelAdd)}
            />
            <div class="mt-2 flex flex-wrap items-center justify-between gap-2">
              <TextFieldInput
                size="sm"
                mono
                value={newKey()}
                placeholder={t("plugin.memory.keyPlaceholder")}
                aria-label={t("plugin.memory.keyLabel")}
                class="h-7 w-52 max-w-full text-2xs"
                onInput={(event) => setNewKey(event.currentTarget.value)}
                onKeyDown={(event) => handleKeyFieldKey(event, () => void add(), cancelAdd)}
              />
              <div class="flex items-center gap-1.5">
                <Button type="button" size="xs" variant="quiet" onClick={cancelAdd}>
                  {t("plugin.memory.cancel")}
                </Button>
                <Button
                  type="button"
                  size="xs"
                  disabled={!!busy() || !newText().trim()}
                  onClick={() => void add()}
                >
                  {t("plugin.memory.save")}
                </Button>
              </div>
            </div>
          </div>
        </Show>

        <Show when={ready() && entries().length > 0}>
          <div class="px-4 py-2">
            <div class="relative">
              <Icon
                name="search"
                class="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
              />
              <TextFieldInput
                type="search"
                size="sm"
                value={query()}
                placeholder={t("plugin.memory.searchPlaceholder")}
                aria-label={t("plugin.memory.searchPlaceholder")}
                class="h-7 pl-8 text-xs"
                onInput={(event) => setQuery(event.currentTarget.value)}
              />
            </div>
          </div>
        </Show>

        <Show
          when={ready() && entries().length > 0}
          fallback={
            <Show when={ready() && !adding()}>
              <p class="px-4 py-5 text-xs leading-5 text-muted-foreground">
                {t("plugin.memory.empty")}
              </p>
            </Show>
          }
        >
          <Show
            when={filtered().length > 0}
            fallback={
              <p class="px-4 py-5 text-xs text-muted-foreground">
                {t("plugin.memory.noMatches", { query: query().trim() })}
              </p>
            }
          >
            <ul class="divide-y divide-border/55">
              <For each={filtered()}>
                {(entry) => {
                  const when = () => updatedLabel(entry.updated_at);
                  const isEditing = () => editing() === entry.id;
                  return (
                    <li class="group px-4 py-3 transition-colors hover:bg-secondary/30">
                      <Show
                        when={isEditing()}
                        fallback={
                          <div class="flex items-start gap-3">
                            <div class="min-w-0 flex-1">
                              <p
                                class={`whitespace-pre-wrap break-words text-xs leading-5 ${
                                  entry.enabled
                                    ? "text-foreground/90"
                                    : "text-muted-foreground line-through"
                                }`}
                              >
                                {entry.text}
                              </p>
                              <div class="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-2xs text-muted-foreground">
                                <Show when={entry.key}>
                                  <span class="rounded bg-secondary/80 px-1.5 py-0.5 font-mono text-2xs text-foreground/80">
                                    {entry.key}
                                  </span>
                                </Show>
                                <span>
                                  {entry.source === "user"
                                    ? t("plugin.memory.source.user")
                                    : t("plugin.memory.source.agent")}
                                </span>
                                <Show when={when()}>
                                  <span aria-hidden="true">·</span>
                                  <span title={entry.updated_at}>{when()}</span>
                                </Show>
                              </div>
                            </div>

                            <div class="flex shrink-0 items-center gap-1 pt-0.5">
                              <div class="flex items-center gap-0.5 opacity-70 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
                                <Tip label={t("plugin.memory.edit")}>
                                  <Button
                                    type="button"
                                    size="icon-xs"
                                    variant="quiet"
                                    aria-label={t("plugin.memory.edit")}
                                    disabled={!!busy()}
                                    onClick={() => startEdit(entry)}
                                  >
                                    <Icon name="pencil" class="size-3.5" />
                                  </Button>
                                </Tip>
                                <Tip label={t("plugin.memory.forget")}>
                                  <Button
                                    type="button"
                                    size="icon-xs"
                                    variant="quiet"
                                    class="hover:text-destructive"
                                    aria-label={t("plugin.memory.forget")}
                                    disabled={!!busy()}
                                    onClick={() => setForgetting(entry)}
                                  >
                                    <Icon name="trash" class="size-3.5" />
                                  </Button>
                                </Tip>
                              </div>
                              <div class="ml-1">
                                <Switch
                                  checked={entry.enabled}
                                  disabled={!!busy()}
                                  aria-label={t("plugin.memory.enabled")}
                                  onChange={(next) => void toggle(entry, next)}
                                />
                              </div>
                            </div>
                          </div>
                        }
                      >
                        <div>
                          <textarea
                            rows={2}
                            value={draft()}
                            aria-label={t("plugin.memory.edit")}
                            class={cn(
                              fieldVariants({ size: "sm" }),
                              "h-auto min-h-[3.5rem] resize-y py-1.5 text-xs leading-5",
                            )}
                            onInput={(event) => setDraft(event.currentTarget.value)}
                            onKeyDown={(event) =>
                              handleTextareaKey(event, () => void save(entry), cancelEdit)
                            }
                          />
                          <div class="mt-2 flex flex-wrap items-center justify-between gap-2">
                            <TextFieldInput
                              size="sm"
                              mono
                              value={draftKey()}
                              placeholder={t("plugin.memory.keyPlaceholder")}
                              aria-label={t("plugin.memory.keyLabel")}
                              class="h-7 w-52 max-w-full text-2xs"
                              onInput={(event) => setDraftKey(event.currentTarget.value)}
                              onKeyDown={(event) =>
                                handleKeyFieldKey(event, () => void save(entry), cancelEdit)
                              }
                            />
                            <div class="flex items-center gap-1.5">
                              <Button type="button" size="xs" variant="quiet" onClick={cancelEdit}>
                                {t("plugin.memory.cancel")}
                              </Button>
                              <Button
                                type="button"
                                size="xs"
                                disabled={!!busy() || !draft().trim()}
                                onClick={() => void save(entry)}
                              >
                                {t("plugin.memory.save")}
                              </Button>
                            </div>
                          </div>
                        </div>
                      </Show>
                    </li>
                  );
                }}
              </For>
            </ul>
          </Show>
        </Show>

        {/* Forgetting everything is not the same as disabling the plugin, and it
            is not the same as forgetting one entry. It gets its own button, and
            its own confirmation, because it cannot be undone. */}
        <Show when={ready() && entries().length > 0}>
          <div class="flex flex-wrap items-center justify-between gap-2 bg-secondary/15 px-4 py-2 text-2xs text-muted-foreground">
            <span class="tabular-nums">
              {query().trim()
                ? t("plugin.memory.filteredStats", {
                    shown: String(filtered().length),
                    total: String(stats().total),
                  })
                : t("plugin.memory.summaryStats", {
                    enabled: String(stats().enabled),
                    total: String(stats().total),
                    chars: stats().chars.toLocaleString(),
                  })}
            </span>
            <Button
              type="button"
              size="xs"
              variant="quiet"
              class="text-muted-foreground hover:text-destructive"
              disabled={!!busy()}
              onClick={() => setClearing(scope() === GLOBAL ? GLOBAL : "workspace")}
            >
              {t("plugin.memory.forgetAll")}
            </Button>
          </div>
        </Show>
      </Card>

      <Show when={error()}>
        <p class="mt-2 break-words text-2xs text-destructive" role="alert">
          {error()}
        </p>
      </Show>

      <ConfirmDialog
        open={forgetting() !== undefined}
        title={t("plugin.memory.forgetTitle")}
        description={t("plugin.memory.forgetBody", { scope: scopeName(), text: forgetting()?.text ?? "" })}
        confirmLabel={t("plugin.memory.forget")}
        cancelLabel={t("plugin.memory.cancel")}
        pending={!!busy()}
        onConfirm={() => {
          const entry = forgetting();
          if (entry) void forget(entry);
        }}
        onCancel={() => setForgetting(undefined)}
      />

      <ConfirmDialog
        open={clearing() !== ""}
        title={t("plugin.memory.forgetAllTitle", { scope: scopeName() })}
        description={t("plugin.memory.forgetAllScope")}
        confirmLabel={t("plugin.memory.forgetAll")}
        cancelLabel={t("plugin.memory.cancel")}
        pending={!!busy()}
        onConfirm={() => void clear(clearing())}
        onCancel={() => setClearing("")}
      />
    </section>
  );
}

function ScopeMenu(props: {
  value: string;
  options: { id: string; label: string; detail?: string }[];
  onChange: (id: string) => void;
}) {
  const [open, setOpen] = createSignal(false);
  const current = () => props.options.find((option) => option.id === props.value) ?? props.options[0];
  const projects = () => props.options.slice(1);
  return (
    <DropdownMenu open={open()} onOpenChange={setOpen} gutter={6}>
      <Tip label={current()?.detail ?? ""} disabled={open() || !current()?.detail}>
        <DropdownMenuTrigger
          class="flex h-7 max-w-full items-center gap-1 rounded-md px-1.5 text-xs text-foreground hover:bg-secondary"
          aria-label={t("plugin.memory.scope.label")}
        >
          <span class="truncate">{current()?.label}</span>
          <svg
            viewBox="0 0 12 12"
            class="size-3 shrink-0 opacity-60"
            fill="none"
            stroke="currentColor"
            stroke-width="1.3"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <path d="M3 4.75 6 7.75l3-3" />
          </svg>
        </DropdownMenuTrigger>
      </Tip>
      <DropdownMenuContent class="max-h-80 w-72 overflow-y-auto">
        <ScopeRow
          option={props.options[0]!}
          selected={props.value === props.options[0]?.id}
          onSelect={() => props.onChange(props.options[0]!.id)}
        />
        <Show when={projects().length > 0}>
          <DropdownMenuSeparator />
        </Show>
        <For each={projects()}>
          {(option) => (
            <ScopeRow
              option={option}
              selected={props.value === option.id}
              onSelect={() => props.onChange(option.id)}
            />
          )}
        </For>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ScopeRow(props: {
  option: { id: string; label: string; detail?: string };
  selected: boolean;
  onSelect: () => void;
}) {
  return (
    <DropdownMenuItem onSelect={props.onSelect} class="items-start justify-between gap-3">
      <span class="min-w-0">
        <span class={`block truncate text-xs ${props.selected ? "text-foreground" : ""}`}>{props.option.label}</span>
        <Show when={props.option.detail}>
          <span class="block truncate text-2xs text-muted-foreground" title={props.option.detail}>
            {props.option.detail}
          </span>
        </Show>
      </span>
      <Show when={props.selected}>
        <svg
          viewBox="0 0 12 12"
          class="mt-0.5 size-3 shrink-0 text-foreground"
          fill="none"
          stroke="currentColor"
          stroke-width="1.6"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d="M2.5 6.2 5 8.6l4.5-5" />
        </svg>
      </Show>
    </DropdownMenuItem>
  );
}
