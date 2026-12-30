import { createMemo, createSignal, For, Show, type JSX } from "solid-js";
import type { SessionView } from "./api";
import { DiffBlock, DiffFileHeader, DiffListHeader, DiffStats } from "./diff";
import { filterChangeFiles, summarizeChanges } from "./diff-model";
import { ChangeFileRow } from "./change-file-row";
import { EmptyState } from "@/components/ui/empty-state";
import { Button } from "@/components/ui/button";
import { t, tn } from "./i18n";

export function SessionChangesPanel(props: {
  files: () => SessionView["files_changed"];
  openFile: () => string | null;
  onOpenFile: (path: string | null) => void;
  onJumpToTurn: (turnIndex: number) => void;
  onCite?: (note: string) => void;
  onOpenInFiles?: (path: string) => void;
  scope?: JSX.Element;
  workspace?: string;
  wrap?: boolean;
  onToggleWrap?: () => void;
}) {
  const [listScrolled, setListScrolled] = createSignal(false);
  const [query, setQuery] = createSignal("");
  const openFile = props.openFile;
  const setOpenFile = props.onOpenFile;
  const filtered = createMemo(() => filterChangeFiles(props.files(), (file) => file.path, query()));
  const totals = createMemo(() => summarizeChanges(props.files()));
  const openIndex = () => filtered().findIndex((file) => file.path === openFile());
  const open = () => props.files().find((file) => file.path === openFile()) ?? null;
  const toggleFile = (path: string) => setOpenFile(openFile() === path ? null : path);
  const stepFile = (delta: -1 | 1) => {
    const list = filtered();
    const next = list[openIndex() + delta];
    if (next) setOpenFile(next.path);
  };
  const combinedPatch = (file: SessionView["files_changed"][number]) =>
    file.edits
      .map((edit) => edit.diff)
      .filter((diff): diff is string => Boolean(diff))
      .join("\n\n") || undefined;

  return (
    <div class="@container flex min-h-0 flex-1 flex-col">
      <div class="flex min-h-0 flex-1 flex-col @min-[560px]:flex-row">
      <div
        class={`relative flex min-h-0 flex-col ${
          open()
            ? "max-h-[40%] shrink-0 border-b border-border @min-[560px]:max-h-none @min-[560px]:w-[clamp(200px,30%,280px)] @min-[560px]:border-b-0 @min-[560px]:border-r"
            : "w-full flex-1"
        }`}
      >
        <Show when={props.files().length > 0 || props.scope}>
          <DiffListHeader
            totalFiles={totals().files}
            shownFiles={filtered().length}
            additions={totals().additions}
            deletions={totals().deletions}
            query={query()}
            onQuery={setQuery}
            scope={props.scope}
          />
        </Show>
        <div
          class={`min-h-0 flex-1 overflow-x-hidden overflow-y-auto py-1.5 ${
            open() ? "px-1.5" : "px-2"
          }`}
          onScroll={(e) => setListScrolled(e.currentTarget.scrollTop > 2)}
        >
          <Show
            when={props.files().length > 0}
            fallback={
              <EmptyState
                icon="branch"
                class="py-12"
                title={t("rail.nothing")}
                description={t("rail.nothing.hint")}
              />
            }
          >
            <Show
              when={filtered().length > 0}
              fallback={
                <p class="px-3 py-6 text-center text-2xs text-muted-foreground">
                  {t("changes.filter.empty")}
                </p>
              }
            >
              <ul class="space-y-0.5">
                <For each={filtered()}>
                  {(file) => (
                    <li>
                      <ChangeFileRow
                        path={file.path}
                        change={file.change}
                        selected={openFile() === file.path}
                        expanded={openFile() === file.path}
                        changeCount={file.count}
                        additions={file.additions}
                        deletions={file.deletions}
                        unexplained={file.unexplained}
                        onClick={() => toggleFile(file.path)}
                      />
                    </li>
                  )}
                </For>
              </ul>
            </Show>
          </Show>
        </div>
        <div
          aria-hidden="true"
          class={`pointer-events-none absolute inset-x-0 top-0 h-4 bg-gradient-to-b from-background via-background/70 to-transparent transition-opacity duration-150 ${
            listScrolled() ? "opacity-100" : "opacity-0"
          }`}
        />
        <div
          aria-hidden="true"
          class="pointer-events-none absolute inset-x-0 bottom-0 h-4 bg-gradient-to-t from-background via-background/70 to-transparent"
        />
      </div>
      <Show when={open()}>
        {(file) => (
          <div class="flex min-h-0 min-w-0 flex-1 flex-col">
            <DiffFileHeader
              path={file().path}
              additions={file().additions}
              deletions={file().deletions}
              patchText={combinedPatch(file())}
              workspace={props.workspace}
              wrap={props.wrap}
              onToggleWrap={props.onToggleWrap}
              canPrev={openIndex() > 0}
              canNext={openIndex() >= 0 && openIndex() < filtered().length - 1}
              onPrev={() => stepFile(-1)}
              onNext={() => stepFile(1)}
              onOpenInFiles={props.onOpenInFiles}
              onClose={() => setOpenFile(null)}
            />
            <div class="min-h-0 flex-1 overflow-x-auto overflow-y-auto px-2.5 py-2">
              <Show when={file().unexplained}>
                <p class="mb-2 rounded-md bg-secondary/60 px-2 py-1.5 text-2xs text-muted-foreground">
                  {tn("file.hidden", file().edits.filter((edit) => !edit.diff).length)}
                </p>
              </Show>
              <For each={file().edits}>
                {(edit, idx) => (
                  <section class="mb-3 last:mb-0">
                    <div class="sticky left-0 mb-1 flex items-center gap-2 bg-background">
                      <span class="rounded-sm bg-secondary px-1.5 py-0.5 text-2xs text-muted-foreground">
                        {edit.whole_file ? t("file.whole") : t("file.region")}
                        <Show when={file().edits.length > 1}>
                          {" "}#{idx() + 1}
                        </Show>
                      </span>
                      <DiffStats additions={edit.additions} deletions={edit.deletions} />
                      <Show when={edit.turn_index >= 0}>
                        <Button
                          type="button"
                          variant="icon"
                          size="xs"
                          class="ml-auto shrink-0 rounded-sm px-1.5"
                          onClick={() => props.onJumpToTurn(edit.turn_index)}
                        >
                          {t("file.jump")}
                        </Button>
                      </Show>
                    </div>
                    <Show
                      when={edit.diff}
                      fallback={
                        <p class="rounded-md bg-secondary/60 px-2 py-1.5 text-2xs text-muted-foreground">
                          {t("file.noDiff")}
                        </p>
                      }
                    >
                      <DiffBlock
                        patch={edit.diff!}
                        file={file().path}
                        wrap={props.wrap}
                        onCite={props.onCite}
                      />
                    </Show>
                  </section>
                )}
              </For>
            </div>
          </div>
        )}
      </Show>
      </div>
    </div>
  );
}
