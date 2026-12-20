import { createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { Button } from "@/components/ui/button";
import { Icon } from "./icons";
import { readDiagnosticErrors, type AggregatedDiagnosticError } from "./diagnostics-api";
import { stamp } from "./i18n";

const POLL_MS = 30_000;

/**
 * Dev-build corner badge showing aggregated `bug` errors from the last 24h.
 * Loaded lazily only under `import.meta.env.DEV` so release builds tree-shake it out.
 */
export default function DevErrorBadge() {
  const [errors, setErrors] = createSignal<AggregatedDiagnosticError[]>([]);
  const [open, setOpen] = createSignal(false);

  const poll = async () => {
    try {
      const res = await readDiagnosticErrors({ since: "24h", kind: "bug" });
      setErrors(res.errors);
    } catch {
      // Service may not be up yet during dev startup.
    }
  };

  onMount(() => {
    void poll();
    const id = setInterval(() => void poll(), POLL_MS);
    onCleanup(() => clearInterval(id));
  });

  const totalCount = () => errors().reduce((sum, item) => sum + item.count, 0);

  return (
    <Show when={errors().length > 0}>
      <div class="fixed right-3 bottom-3 z-50 flex flex-col items-end gap-2">
        <Show when={open()}>
          <div
            role="dialog"
            aria-label="Recent dev errors"
            class="surface-dialog flex max-h-[60vh] w-[28rem] max-w-[calc(100vw-2rem)] flex-col overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground shadow-lg"
          >
            <div class="flex items-center justify-between border-b border-border px-3 py-2">
              <span class="text-xs font-medium text-foreground">
                Dev bugs (24h · {errors().length} unique / {totalCount()} total)
              </span>
              <Button
                type="button"
                size="icon-2xs"
                variant="icon"
                aria-label="Close"
                onClick={() => setOpen(false)}
              >
                <Icon name="x" class="size-3.5" />
              </Button>
            </div>
            <div class="divide-y divide-border overflow-y-auto px-3 py-1">
              <For each={errors()}>
                {(item) => (
                  <div class="py-2 text-2xs">
                    <div class="flex items-center justify-between gap-2">
                      <span class="font-mono font-medium text-destructive">{item.source}</span>
                      <span class="tabular-nums text-muted-foreground">
                        ×{item.count} · {stamp(item.last_at)}
                      </span>
                    </div>
                    <p class="mt-0.5 break-words font-mono text-foreground">{item.sample.message}</p>
                    <Show when={item.sample.stack}>
                      <details class="mt-1 text-muted-foreground">
                        <summary class="cursor-pointer">Stack</summary>
                        <pre class="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-all rounded bg-secondary/60 p-1.5 font-mono text-[10px] leading-relaxed select-text">
                          {item.sample.stack}
                        </pre>
                      </details>
                    </Show>
                  </div>
                )}
              </For>
            </div>
          </div>
        </Show>

        <Button
          type="button"
          size="xs"
          variant="outline"
          class="border-destructive/40 bg-popover text-destructive shadow-sm hover:bg-destructive/10"
          onClick={() => {
            if (!open()) void poll();
            setOpen((v) => !v);
          }}
        >
          <Icon name="alert" class="size-3" />
          <span class="tabular-nums">{errors().length}</span>
        </Button>
      </div>
    </Show>
  );
}
