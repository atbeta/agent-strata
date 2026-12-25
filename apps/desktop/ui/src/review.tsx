import { createEffect, createMemo, createSignal, For, Show, type JSX } from "solid-js";
import type { ReviewDiff } from "./api";
import { t } from "./i18n";
import { ChangeFileRow, type ChangeKind } from "./change-file-row";
import { DiffView } from "@/components/ui/diff-view";
import { DiffFileHeader, DiffListHeader } from "./diff";
import { filterChangeFiles, summarizeChanges } from "./diff-model";

function changeKind(status: NonNullable<ReviewDiff["status"]>): ChangeKind {
  if (status === "added") return "add";
  if (status === "deleted") return "delete";
  return "modify";
}

/** One repo diff as a file list plus the patch. A line click cites it in the composer. */
export function ReviewPane(props: {
  files: ReviewDiff[];
  layout: "unified" | "split";
  onToggleLayout?: () => void;
  wrap?: boolean;
  onToggleWrap?: () => void;
  workspace?: string;
  scope?: JSX.Element;
  onRefresh?: () => void;
  refreshing?: boolean;
  onOpenInFiles?: (path: string) => void;
  onComment: (note: string) => void;
}) {
  const named = createMemo(() => props.files.filter((file) => file.file));
  const [query, setQuery] = createSignal("");
  const filtered = createMemo(() => filterChangeFiles(named(), (file) => file.file!, query()));
  const totals = createMemo(() => summarizeChanges(named()));
  const [selected, setSelected] = createSignal<string | null>(null);
  createEffect(() => {
    const files = filtered();
    if (!files.some((file) => file.file === selected())) setSelected(files[0]?.file ?? null);
  });
  const currentIndex = () => filtered().findIndex((file) => file.file === selected());
  const current = () => {
    const idx = currentIndex();
    return idx >= 0 ? filtered()[idx]! : null;
  };
  const stepFile = (delta: -1 | 1) => {
    const list = filtered();
    const next = list[currentIndex() + delta];
    if (next?.file) setSelected(next.file);
  };

  return (
    <div class="@container flex min-h-0 flex-1 flex-col">
      <div class="flex min-h-0 flex-1 flex-col @min-[560px]:flex-row">
        <div class="flex max-h-[40%] shrink-0 flex-col border-b border-border @min-[560px]:max-h-none @min-[560px]:w-[clamp(200px,30%,280px)] @min-[560px]:border-b-0 @min-[560px]:border-r">
          <DiffListHeader
            totalFiles={totals().files}
            shownFiles={filtered().length}
            additions={totals().additions}
            deletions={totals().deletions}
            query={query()}
            onQuery={setQuery}
            scope={props.scope}
            onRefresh={props.onRefresh}
            refreshing={props.refreshing}
          />
          <Show
            when={filtered().length > 0}
            fallback={
              <p class="px-3 py-6 text-center text-2xs text-muted-foreground">
                {t("changes.filter.empty")}
              </p>
            }
          >
            <ul class="min-h-0 flex-1 space-y-0.5 overflow-y-auto px-1.5 py-1.5">
              <For each={filtered()}>
                {(file) => (
                  <li>
                    <ChangeFileRow
                      path={file.file!}
                      change={file.status ? changeKind(file.status) : undefined}
                      selected={selected() === file.file}
                      additions={file.additions}
                      deletions={file.deletions}
                      onClick={() => setSelected(file.file!)}
                    />
                  </li>
                )}
              </For>
            </ul>
          </Show>
        </div>
        <div class="flex min-h-0 min-w-0 flex-1 flex-col">
          <Show when={current()}>
            {(file) => (
              <DiffFileHeader
                path={file().file!}
                additions={file().additions}
                deletions={file().deletions}
                patchText={file().patch}
                workspace={props.workspace}
                layout={props.layout}
                onToggleLayout={props.onToggleLayout}
                wrap={props.wrap}
                onToggleWrap={props.onToggleWrap}
                canPrev={currentIndex() > 0}
                canNext={currentIndex() >= 0 && currentIndex() < filtered().length - 1}
                onPrev={() => stepFile(-1)}
                onNext={() => stepFile(1)}
                onOpenInFiles={props.onOpenInFiles}
              />
            )}
          </Show>
          <div class="min-h-0 min-w-0 flex-1 overflow-auto">
            <Show
              when={current()?.patch}
              fallback={<p class="px-3 py-4 text-xs text-muted-foreground">{t("file.noDiff")}</p>}
            >
              {(patch) => (
                <DiffView
                  patch={patch()}
                  file={current()!.file!}
                  layout={props.layout}
                  wrap={props.wrap}
                  onCite={props.onComment}
                />
              )}
            </Show>
          </div>
        </div>
      </div>
    </div>
  );
}
