import { createResource, createSignal, For, Show } from "solid-js";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { revealPath } from "./api";
import { fmtBytes } from "./bytes";
import {
  readDiagnosticErrors,
  readDiagnosticsSummary,
  restoreBackup,
  runManualBackup,
} from "./diagnostics-api";
import { explain, fadeSignal } from "./errors";
import { stamp, t } from "./i18n";
import { Icon } from "./icons";
import { settled } from "./resource";
import { Card, Group, Row } from "./settings-blocks";
import { inDesktopShell } from "./shell";

export function DataSettings() {
  const [summary, { refetch: refetchSummary }] = createResource(readDiagnosticsSummary);
  const [diskErrors] = createResource(async () => {
    try {
      const res = await readDiagnosticErrors({ code: "disk.low", since: "24h" });
      return res.errors;
    } catch {
      return [];
    }
  });

  const [restoreOpen, setRestoreOpen] = createSignal(false);
  const [selectedBackup, setSelectedBackup] = createSignal<string>("");
  const [restoring, setRestoring] = createSignal(false);
  const [backingUp, setBackingUp] = createSignal(false);
  const [note, setNote] = fadeSignal("");
  const [err, setErr] = fadeSignal("");

  const data = () => settled(summary);
  const backups = () => data()?.backups ?? [];
  const hasDiskLow = () => (settled(diskErrors)?.length ?? 0) > 0;

  const localMeta = () => {
    const s = data();
    if (!s) return "";
    const size = fmtBytes(s.db.bytes);
    if (!s.last_backup) return size;
    return `${size} · ${t("settings.data.lastBackup", { time: stamp(s.last_backup.at) })}`;
  };

  const revealFile = async (path: string | null | undefined) => {
    if (!path) return;
    setErr("");
    setNote("");
    try {
      await revealPath(path);
    } catch (e) {
      setErr(explain(e, "error.action"));
    }
  };

  const openRestore = () => {
    const list = backups();
    if (list.length === 0) return;
    setSelectedBackup(list[0]!.name);
    setRestoreOpen(true);
  };

  const runBackup = async () => {
    if (backingUp()) return;
    setBackingUp(true);
    setErr("");
    setNote("");
    try {
      const res = await runManualBackup();
      await refetchSummary();
      setNote(t("settings.data.backupDone", { name: res.name }));
    } catch (e) {
      setErr(explain(e, "error.maintenance"));
    } finally {
      setBackingUp(false);
    }
  };

  const runRestore = async () => {
    const name = selectedBackup();
    if (!name) return;
    setRestoring(true);
    setErr("");
    setNote("");
    try {
      await restoreBackup(name);
      setRestoreOpen(false);
      location.reload();
    } catch (e) {
      setErr(explain(e, "error.maintenance"));
      setRestoreOpen(false);
    } finally {
      setRestoring(false);
    }
  };

  return (
    <Group label={t("settings.data.group")}>
      <Card>
        <Show
          when={data()}
          fallback={
            <p class="py-3 text-sm text-muted-foreground">
              {summary.error ? explain(summary.error, "error.storage") : t("settings.data.loading")}
            </p>
          }
        >
          {(snap) => (
            <>
              <Row
                label={t("settings.data.localLabel")}
                meta={localMeta()}
                hint={t("settings.data.localBackupHint")}
                controlClass="w-auto"
                note={
                  <>
                    <Show when={snap().large}>
                      <p class="mt-1 text-2xs text-muted-foreground">
                        {t("settings.data.largeHint")}
                      </p>
                    </Show>
                    <Show when={hasDiskLow()}>
                      <p class="mt-1 text-2xs text-muted-foreground">
                        {t("settings.data.diskLowHint")}
                      </p>
                    </Show>
                    <Show when={err() || note()}>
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
                  </>
                }
              >
                <Show when={inDesktopShell() && snap().db.path}>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => void revealFile(snap().db.path)}
                  >
                    {t("settings.data.reveal")}
                  </Button>
                </Show>
              </Row>

              <Show when={snap().db.path || inDesktopShell()}>
                <Row
                  label={t("settings.data.backupGroup")}
                  hint={
                    inDesktopShell() && backups().length === 0
                      ? t("settings.data.noBackups")
                      : t("settings.data.backupHint")
                  }
                  controlClass="w-auto"
                >
                  <div class="flex flex-wrap items-center gap-2">
                    <Show when={snap().db.path}>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={backingUp() || restoring()}
                        onClick={() => void runBackup()}
                      >
                        {backingUp() ? t("settings.data.backingUp") : t("settings.data.backupNow")}
                      </Button>
                    </Show>
                    <Show when={inDesktopShell()}>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={backups().length === 0 || restoring()}
                        onClick={openRestore}
                      >
                        {t("settings.data.chooseBackup")}
                      </Button>
                    </Show>
                  </div>
                </Row>
              </Show>

              <Show when={snap().backend_db}>
                {(backendDb) => (
                  <Row
                    label={t("settings.data.backendDbLabel")}
                    meta={fmtBytes(backendDb().bytes)}
                    hint={t("settings.data.backendDbHint")}
                    controlClass="w-auto"
                  >
                    <Show when={inDesktopShell()}>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => void revealFile(backendDb().path)}
                      >
                        {t("settings.data.reveal")}
                      </Button>
                    </Show>
                  </Row>
                )}
              </Show>
            </>
          )}
        </Show>
      </Card>

      <ConfirmDialog
        open={restoreOpen()}
        title={t("settings.data.restoreTitle")}
        description={t("settings.data.restoreBody")}
        confirmLabel={t("settings.data.restoreConfirm")}
        cancelLabel={t("confirm.cancel")}
        pending={restoring()}
        confirmDisabled={!selectedBackup()}
        onConfirm={() => void runRestore()}
        onCancel={() => setRestoreOpen(false)}
      >
        <div class="flex max-h-48 flex-col gap-1 overflow-y-auto">
          <For each={backups()}>
            {(item) => {
              const active = () => selectedBackup() === item.name;
              return (
                <Button
                  type="button"
                  size="sm"
                  variant={active() ? "secondary" : "quiet"}
                  class="h-auto w-full justify-between px-2.5 py-2 text-left"
                  onClick={() => setSelectedBackup(item.name)}
                >
                  <span class="min-w-0 truncate font-mono text-2xs">{item.name}</span>
                  <span class="ml-2 shrink-0 text-2xs tabular-nums text-muted-foreground">
                    {fmtBytes(item.bytes)} · {stamp(item.modified_at)}
                  </span>
                </Button>
              );
            }}
          </For>
        </div>
      </ConfirmDialog>
    </Group>
  );
}
