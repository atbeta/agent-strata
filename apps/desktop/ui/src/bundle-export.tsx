import { createSignal, For, Show } from "solid-js";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { fmtBytes } from "./bytes";
import { explain } from "./errors";
import { Icon } from "./icons";
import { t } from "./i18n";
import { Row } from "./settings-blocks";
import { type BundlePreview, exportDiagnosticBundle, previewDiagnosticBundle } from "./diagnostics-api";
import { readLoggedErrors } from "./error-log";

export function BundleExportRow() {
  const [previewing, setPreviewing] = createSignal(false);
  const [exporting, setExporting] = createSignal(false);
  const [preview, setPreview] = createSignal<BundlePreview | null>(null);
  const [note, setNote] = createSignal("");
  const [err, setErr] = createSignal("");
  let uiErrorsSnapshot: unknown[] = [];

  const openPreview = async () => {
    if (previewing() || exporting()) return;
    setPreviewing(true);
    setErr("");
    setNote("");
    try {
      uiErrorsSnapshot = readLoggedErrors();
      const next = await previewDiagnosticBundle(uiErrorsSnapshot);
      setPreview(next);
    } catch (e) {
      setErr(explain(e, "error.action"));
    } finally {
      setPreviewing(false);
    }
  };

  const confirmExport = async () => {
    if (!preview() || exporting()) return;
    setExporting(true);
    setErr("");
    try {
      const bundle = await exportDiagnosticBundle(uiErrorsSnapshot);
      setPreview(null);
      setNote(t("settings.about.bundleExported", { name: bundle.name }));
    } catch (e) {
      setErr(explain(e, "error.action"));
      setPreview(null);
    } finally {
      setExporting(false);
    }
  };

  const busy = () => previewing() || exporting();

  return (
    <>
      <Row
        label={t("settings.about.bundleLabel")}
        hint={t("settings.about.reportHint")}
        controlClass="w-auto"
        note={
          <Show when={note() || err()}>
            <p
              role={err() ? "alert" : "status"}
              class={`mt-1.5 flex items-center gap-1.5 text-2xs ${
                err() ? "text-destructive" : "text-muted-foreground"
              }`}
            >
              <Icon name={err() ? "alert" : "check"} class="size-3 shrink-0" />
              {err() || note()}
            </p>
          </Show>
        }
      >
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy()}
          aria-busy={busy()}
          onClick={() => void openPreview()}
        >
          {previewing() ? t("settings.about.bundlePreviewing") : exporting() ? t("settings.about.exporting") : t("settings.about.exportBundle")}
        </Button>
      </Row>
      <Dialog
        open={preview() !== null}
        label={t("settings.about.bundlePreviewTitle")}
        onClose={() => {
          if (!exporting()) setPreview(null);
        }}
        class="w-[32rem] p-5"
      >
        <h2 class="text-base font-semibold leading-6 text-foreground">{t("settings.about.bundlePreviewTitle")}</h2>
        <p class="mt-1 text-sm leading-6 text-muted-foreground">{t("settings.about.bundlePreviewBody")}</p>
        <Show when={preview()}>
          {(p) => (
            <div class="mt-3 flex min-h-0 flex-col gap-2 overflow-y-auto text-xs">
              <ul class="flex flex-col gap-0.5 font-mono text-2xs">
                <For each={p().files}>
                  {(f) => (
                    <li class="flex items-center justify-between gap-3">
                      <span class="truncate">{f.name}</span>
                      <span class="shrink-0 tabular-nums text-muted-foreground">{fmtBytes(f.bytes)}</span>
                    </li>
                  )}
                </For>
              </ul>
              <pre class="max-h-48 overflow-auto whitespace-pre-wrap rounded bg-muted p-2 text-2xs">{p().summaryText}</pre>
            </div>
          )}
        </Show>
        <div class="mt-5 flex shrink-0 flex-wrap justify-end gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            class="min-w-16"
            disabled={exporting()}
            onClick={() => setPreview(null)}
          >
            {t("confirm.cancel")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="default"
            disabled={exporting()}
            aria-busy={exporting()}
            onClick={() => void confirmExport()}
          >
            {exporting() ? t("settings.about.exporting") : t("settings.about.bundleConfirmExport")}
          </Button>
        </div>
      </Dialog>
    </>
  );
}
