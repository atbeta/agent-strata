import { createEffect, ErrorBoundary, on, onCleanup, type JSX } from "solid-js";
import { Button } from "@/components/ui/button";
import { t } from "./i18n";
import { describeError, recordError } from "./error-log";

/** Which part of the window a guard stands in front of. */
export type GuardScope = "app" | "sidebar" | "main";

const BODY_KEY = {
  app: "crash.body.app",
  sidebar: "crash.body.sidebar",
  main: "crash.body.main",
} as const;

/** Keep selectable diagnostics available without putting a stack trace above the recovery action. */
function CrashPanel(props: { scope: GuardScope; error: unknown; onRetry: () => void }) {
  const detail = () => describeError(props.error);
  return (
    <div role="alert" class="flex h-full min-h-0 flex-col gap-2 overflow-y-auto p-4">
      <p class="text-sm font-medium text-foreground">{t("crash.title")}</p>
      <p class="text-xs text-muted-foreground">{t(BODY_KEY[props.scope])}</p>
      <details class="text-xs text-muted-foreground">
        <summary class="cursor-pointer">{t("error.details")}</summary>
        <pre class="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-md bg-secondary/60 p-2 font-mono text-2xs leading-relaxed select-text">
          {detail().message}
          {detail().stack ? `\n\n${detail().stack}` : ""}
        </pre>
      </details>
      <div class="shrink-0">
        <Button size="sm" variant="outline" onClick={() => props.onRetry()}>
          {t("crash.retry")}
        </Button>
      </div>
    </div>
  );
}

// Solid throws a string for a late Show accessor read. The boundary receives
// an Error with different messages in the release and development runtimes.
function staleShowRead(error: unknown): boolean {
  return error instanceof Error && (
    error.message === "Stale read from <Show>." ||
    error.message.startsWith("Attempting to access a stale value from <Show> ")
  );
}

/**
 * A boundary that keeps one failure from freezing the window.
 *
 * Without an owner that answers for it, a computation that throws takes the
 * rest of its update batch with it: `runUpdates` drops the effects queue and
 * `writeSignal` never re-queues a node that is already stale, so every binding
 * queued behind the thrower stops being notified for good. That is the frozen
 * sidebar — the list stops redrawing while its data keeps moving, and the
 * route-driven pane beside it keeps working, which is what makes it read as a
 * selection that will not move.
 *
 * With a boundary above the thrower, `handleError` schedules the boundary
 * instead of rethrowing, the queue survives, and the rest of the batch still
 * runs. The subtree is disposed and replaced by the panel; `reset` rebuilds it,
 * which is also the only cure for a binding that has already gone dead.
 */
export function Guarded(props: { scope: GuardScope; page?: string; resetOn?: () => unknown; children: JSX.Element }) {
  let retried: { route: unknown } | undefined;
  return (
    <ErrorBoundary
      fallback={(error, reset) => {
        // Written here rather than in an effect: this is the one moment the
        // failure is known, and an effect under an errored boundary is exactly
        // the thing that has just stopped being notified.
        const where = props.page ? `${props.scope}/${props.page}` : props.scope;
        recordError({ kind: "boundary", error, where });
        if (props.resetOn) createEffect(on(props.resetOn, () => reset(), { defer: true }));
        if (props.scope === "main" && staleShowRead(error)) {
          const route = props.resetOn?.();
          if (!retried || retried.route !== route) {
            // Let the invalidating update finish before rebuilding the page.
            // A second failure on this route must stop at the manual retry.
            retried = { route };
            let cancelled = false;
            onCleanup(() => { cancelled = true; });
            queueMicrotask(() => {
              if (!cancelled) reset();
            });
            return null;
          }
        }
        return <CrashPanel scope={props.scope} error={error} onRetry={reset} />;
      }}
    >
      {props.children}
    </ErrorBoundary>
  );
}
