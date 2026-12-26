import { Show } from "solid-js";
import { RowButton } from "@/components/ui/row-button";
import { FileTypeIcon } from "./file-icon";
import { num, t, tn } from "./i18n";

export type ChangeKind = "add" | "delete" | "modify";

function fileName(path: string): string {
  const parts = path.split(/[/\\]/).filter(Boolean);
  return parts.at(-1) || path;
}

/**
 * The folder line under a file name.
 *
 * A path that starts at the filesystem root keeps that root — `/repo/src/app.ts`
 * reads as `/repo/src`, not `repo/src` — and joins with the separator the path
 * itself uses, so a Windows path does not come back with mixed slashes.
 */
function parentPath(path: string): string | undefined {
  const parts = path.split(/[/\\]/).filter(Boolean);
  if (parts.length <= 1) return undefined;
  const lead = /^[\\/]+/.exec(path)?.[0] ?? "";
  const sep = lead ? lead[0]! : path.includes("\\") && !path.includes("/") ? "\\" : "/";
  return `${lead}${parts.slice(0, -1).join(sep)}`;
}

function changeWord(change: ChangeKind): string {
  if (change === "add") return t("file.added");
  if (change === "delete") return t("file.deleted");
  return t("file.edited");
}

function changeBadge(change: ChangeKind): { letter: string; tone: string } {
  if (change === "add") return { letter: "A", tone: "text-diff-add-fg" };
  if (change === "delete") return { letter: "D", tone: "text-diff-del-fg" };
  return { letter: "M", tone: "text-status-completed" };
}

export function ChangeFileRow(props: {
  path: string;
  change?: ChangeKind;
  selected: boolean;
  expanded?: boolean;
  changeCount?: number;
  additions: number;
  deletions: number;
  unexplained?: boolean;
  onClick: () => void;
}) {
  const status = () => (props.change ? changeWord(props.change) : undefined);
  const dir = () => parentPath(props.path);
  return (
    <RowButton
      aria-expanded={props.expanded}
      aria-current={props.selected ? "true" : undefined}
      aria-label={status() ? `${props.path}, ${status()}` : props.path}
      onClick={props.onClick}
      title={status() ? `${props.path} · ${status()}` : props.path}
      class={`items-start gap-2 px-2 py-1.5 ${props.selected ? "bg-accent text-foreground" : ""}`}
    >
      <span class="mt-0.5 shrink-0">
        <FileTypeIcon name={fileName(props.path)} />
      </span>
      <span class="min-w-0 flex-1">
        <span class="flex min-w-0 items-baseline gap-1.5">
          <span class="block truncate text-sm">{fileName(props.path)}</span>
          <Show when={(props.changeCount ?? 0) > 1}>
            <span class="shrink-0 text-2xs text-muted-foreground">
              {tn("file.changes", props.changeCount!)}
            </span>
          </Show>
        </span>
        <Show when={dir()}>
          {(folder) => (
            <span class="block truncate font-mono text-2xs text-muted-foreground/80">
              {folder()}
            </span>
          )}
        </Show>
      </span>
      <span class="mt-0.5 flex shrink-0 items-center gap-1.5 font-mono text-2xs tabular-nums">
        <Show when={props.additions > 0 || props.deletions > 0}>
          <span class="flex items-center gap-1" title={props.unexplained ? t("file.partial") : undefined}>
            <Show when={props.additions > 0}>
              <span class="text-diff-add-fg">
                {props.unexplained ? "≥+" : "+"}
                {num(props.additions)}
              </span>
            </Show>
            <Show when={props.deletions > 0}>
              <span class="text-diff-del-fg">−{num(props.deletions)}</span>
            </Show>
          </span>
        </Show>
        <Show when={props.change}>
          {(change) => {
            const badge = () => changeBadge(change());
            return (
              <span
                class={`w-3 text-center font-semibold ${badge().tone}`}
                aria-hidden="true"
              >
                {badge().letter}
              </span>
            );
          }}
        </Show>
      </span>
    </RowButton>
  );
}
