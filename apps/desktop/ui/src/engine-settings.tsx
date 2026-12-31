import { createEffect, createResource, createSignal, onCleanup, Show } from "solid-js";
import {
  evaluateOpencodeVersion,
  OPENCODE_VERIFIED_BASELINES,
} from "@agent-strata/api";
import {
  readOpencodeLaunch,
  saveOpencodeMode,
  type Connection,
  type OpencodeApiVersion,
  type OpencodeLaunchMode,
  type OpencodeRuntime,
} from "./api";
import {
  checkOpencodeRuntime,
  chooseOpencodeBinary,
  opencodeLogin,
  restartOpencode,
  setOpencodeBinary,
} from "./opencode-runtime";
import { settled } from "./resource";
import { inDesktopShell } from "./shell";
import { stamp, t } from "./i18n";
import { explain, fadeSignal } from "./errors";
import { Icon } from "./icons";
import { Button } from "@/components/ui/button";
import { Collapsible } from "@/components/ui/collapsible";
import { Switch } from "@/components/ui/switch";
import { TextFieldInput } from "@/components/ui/text-field";
import { Row, Segmented } from "./settings-blocks";
import { runtimeErrorText } from "./runtime-error";
import { sourceColor } from "./source-color";
import { Tip } from "./tip";
import { useRefreshFeedback } from "./use-refresh";
import type { ConnectionsCtl } from "./use-connections";
import { cn } from "@/lib/utils";

/**
 * The app-managed OpenCode engine, rendered as the first peer row inside the
 * unified Connections card rather than in a separate section above it.
 *
 * Lifecycle, API version, and binary path fold cleanly under the row's
 * Configure toggle — staying out of the way when healthy, and opening
 * automatically if the executable is missing or errored.
 */
export function ManagedEngineRow(props: {
  conns: ConnectionsCtl;
  hasSchemaDrift?: (conn: Connection) => boolean;
  onPresence?: (shown: boolean) => void;
}) {
  const [launch, { refetch: refetchLaunch }] = createResource(readOpencodeLaunch);
  const [mode, setMode] = createSignal<OpencodeLaunchMode>("embed");
  const [initialMode, setInitialMode] = createSignal<OpencodeLaunchMode>("embed");
  const [apiVersion, setApiVersion] = createSignal<OpencodeApiVersion>("v1");
  const [initialApiVersion, setInitialApiVersion] = createSignal<OpencodeApiVersion>("v1");
  const [runtime, setRuntime] = createSignal<OpencodeRuntime>();
  const [runtimeBusy, setRuntimeBusy] = createSignal(false);
  const [restarting, setRestarting] = createSignal<"restart" | "start" | undefined>();
  const [runtimeErr, setRuntimeErr] = fadeSignal("");
  const [runtimeNote, setRuntimeNote] = fadeSignal("");
  const [restartArmed, setRestartArmed] = createSignal(false);
  let armTimer: ReturnType<typeof setTimeout> | undefined;
  let refetchTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  const disarmRestart = () => {
    clearTimeout(armTimer);
    armTimer = undefined;
    setRestartArmed(false);
  };
  onCleanup(() => {
    disposed = true;
    clearTimeout(armTimer);
    clearTimeout(refetchTimer);
  });
  const [hydrated, setHydrated] = createSignal(false);
  const [saveErr, setSaveErr] = fadeSignal("");
  const [loginUser, setLoginUser] = createSignal("");
  const [loginPass, setLoginPass] = createSignal("");
  const [loginBusy, setLoginBusy] = createSignal(false);
  const [settingsOpen, setSettingsOpen] = createSignal(false);

  const launchData = () => (launch.error ? undefined : launch());
  const live = () => settled(props.conns.conns)?.connections ?? [];
  /** The connection the shell's own server answers on, once the service has made it. */
  const engineConnection = () => live().find((conn) => conn.placement === "embed");

  // Hide the managed-engine row in web deployments where no desktop shell owns
  // an embedded OpenCode process (`state === "unmanaged"` or missing endpoint).
  const shown = () => {
    if (inDesktopShell()) return true;
    if (launch.loading) return true;
    const data = launchData();
    if (!data || data.state === "unmanaged") return false;
    return true;
  };
  createEffect(() => {
    props.onPresence?.(shown());
  });

  const binaryTrouble = () =>
    hydrated() &&
    mode() !== "external" &&
    (runtime()?.source === "missing" || runtime()?.error !== undefined || runtimeErr() !== "");
  const showPanel = () => settingsOpen() || binaryTrouble();
  const modeDirty = () => hydrated() && mode() !== initialMode();
  const apiVersionDirty = () => hydrated() && apiVersion() !== initialApiVersion();
  const compatibility = () => {
    if (!hydrated() || mode() === "external" || runtime()?.error) return undefined;
    return evaluateOpencodeVersion(runtime()?.version, apiVersion());
  };
  const compatNotice = () => {
    const c = compatibility();
    if (!c) return "";
    if (c.status === "outdated") {
      return t("settings.opencode.compat.outdated", {
        version: c.version,
        baseline: c.baseline ?? "",
      });
    }
    if (c.status === "prerelease") {
      return t("settings.opencode.compat.prerelease", { baseline: c.baseline ?? "" });
    }
    if (c.status === "major_mismatch") {
      return t("settings.opencode.compat.majorMismatch", {
        version: c.version,
        api: c.apiVersion ?? apiVersion(),
      });
    }
    if (c.status === "unverified_major") {
      return t("settings.opencode.compat.unverifiedMajor", {
        v1: OPENCODE_VERIFIED_BASELINES.v1,
        v2: OPENCODE_VERIFIED_BASELINES.v2,
      });
    }
    return "";
  };

  const runtimeSource = () => {
    switch (runtime()?.source) {
      case "setting":
        return t("settings.opencode.sourceShort.setting");
      case "env":
        return t("settings.opencode.sourceShort.env");
      case "path":
        return t("settings.opencode.sourceShort.path");
      case "missing":
        return t("settings.opencode.sourceShort.missing");
      case "external":
        return t("settings.opencode.sourceShort.external");
      default:
        return "—";
    }
  };
  const runtimeTone = () => {
    if (hydrated() && mode() === "external") return "bg-muted-foreground/40";
    if (restarting()) return "bg-status-cancelled motion-safe:animate-pulse";
    switch (launchData()?.state) {
      case "running":
        return "bg-status-active";
      case "missing":
      case "stopped":
      case "authFailed":
        return "bg-status-error";
      case "starting":
      case "restarting":
      case "authRequired":
        return "bg-status-cancelled";
      default:
        return "bg-muted-foreground/40";
    }
  };
  const runtimeState = () => {
    if (hydrated() && mode() === "external") return t("settings.opencode.state.external");
    if (restarting() === "start") return t("settings.opencode.state.starting");
    if (restarting() === "restart") return t("settings.opencode.state.restarting");
    switch (launchData()?.state) {
      case "starting":
        return t("settings.opencode.state.starting");
      case "running":
        return t("settings.opencode.state.running");
      case "missing":
        return t("settings.opencode.state.missing");
      case "restarting":
        return t("settings.opencode.state.restarting");
      case "stopped":
        return t("settings.opencode.state.stopped");
      case "external":
        return t("settings.opencode.state.external");
      case "authRequired":
        return t("settings.opencode.state.authRequired");
      case "authFailed":
        return t("settings.opencode.state.authFailed");
      case "unmanaged":
        return t("settings.opencode.state.unmanaged");
      default:
        return "—";
    }
  };

  const checkFeedback = useRefreshFeedback();
  const checkLabel = () =>
    checkFeedback.refreshing()
      ? t("common.refreshing")
      : checkFeedback.refreshed()
        ? t("common.refreshed")
        : t("settings.opencode.check");

  const checkRuntime = async (): Promise<boolean> => {
    setRuntimeBusy(true);
    setRuntimeErr("");
    setRuntimeNote("");
    try {
      const report = await checkOpencodeRuntime();
      if (report) {
        setRuntime(report);
        return true;
      }
      setRuntimeErr(t("settings.opencode.desktopOnly"));
      return false;
    } catch (e) {
      setRuntimeErr(explain(e, "error.engineCheck"));
      return false;
    } finally {
      setRuntimeBusy(false);
    }
  };
  const recheckRuntime = () => checkFeedback.run(checkRuntime);
  const pickRuntime = async () => {
    setRuntimeErr("");
    setRuntimeNote("");
    try {
      const picked = await chooseOpencodeBinary(t("settings.opencode.chooseBin"));
      if (!picked) return;
      setRuntimeBusy(true);
      const report = await setOpencodeBinary(picked);
      if (report) {
        setRuntime(report);
        setRuntimeNote(t("settings.opencode.binSaved"));
      }
    } catch (e) {
      setRuntimeErr(explain(e, "error.engineSave"));
    } finally {
      setRuntimeBusy(false);
    }
  };
  const clearRuntime = async () => {
    setRuntimeBusy(true);
    setRuntimeErr("");
    setRuntimeNote("");
    try {
      const report = await setOpencodeBinary(null);
      if (report) {
        setRuntime(report);
        setRuntimeNote(t("settings.opencode.binCleared"));
      }
    } catch (e) {
      setRuntimeErr(explain(e, "error.engineSave"));
    } finally {
      setRuntimeBusy(false);
    }
  };
  const restartRuntime = async () => {
    const wasRunning = launchData()?.state === "running";
    disarmRestart();
    setRestarting(wasRunning ? "restart" : "start");
    setRuntimeBusy(true);
    setRuntimeErr("");
    setRuntimeNote("");
    const startedAt = Date.now();
    // When restarting a live engine, wait until the supervisor actually leaves
    // `running` (enters restarting/starting) before accepting `running` again,
    // so an early poll against the old child never flashes "restarted" early.
    let sawLeave = !wasRunning;
    try {
      await restartOpencode();
      for (let i = 0; i < 50; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 300));
        if (disposed) return;
        const next = await readOpencodeLaunch();
        if (disposed) return;
        if (next.state !== "running") sawLeave = true;
        if (next.state === "running" && (sawLeave || Date.now() - startedAt >= 4_000)) {
          const remaining = Math.max(0, 600 - (Date.now() - startedAt));
          if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining));
          if (disposed) return;
          setRuntime(next.runtime);
          await refetchLaunch();
          setRuntimeNote(t("settings.opencode.restarted"));
          props.conns.refetchConns();
          clearTimeout(refetchTimer);
          refetchTimer = setTimeout(() => {
            if (!disposed) props.conns.refetchConns();
          }, 2_500);
          return;
        }
        if (next.state === "missing" || next.state === "stopped") {
          throw new Error(t("settings.opencode.restartFailed"));
        }
        if (next.state === "authRequired" || next.state === "authFailed") {
          await refetchLaunch();
          return;
        }
      }
      setRuntimeNote(t("settings.opencode.restartSlow"));
    } catch (e) {
      setRuntimeErr(explain(e, "settings.opencode.restartFailed"));
    } finally {
      setRestarting(undefined);
      setRuntimeBusy(false);
    }
  };
  const armRestart = () => {
    if (!restartArmed()) {
      clearTimeout(armTimer);
      setRestartArmed(true);
      armTimer = setTimeout(() => {
        armTimer = undefined;
        setRestartArmed(false);
      }, 4_000);
      return;
    }
    disarmRestart();
    void restartRuntime();
  };
  const submitLogin = async () => {
    const username = loginUser().trim();
    const password = loginPass();
    if (!username || !password || loginBusy()) return;
    setLoginBusy(true);
    setRuntimeErr("");
    setRuntimeNote("");
    try {
      await opencodeLogin(username, password);
      for (let i = 0; i < 30; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        const next = await readOpencodeLaunch();
        if (next.state === "running") {
          setLoginPass("");
          setRuntime(next.runtime);
          await refetchLaunch();
          setRuntimeNote(t("settings.opencode.restarted"));
          props.conns.refetchConns();
          setTimeout(() => props.conns.refetchConns(), 2_500);
          return;
        }
        if (next.state === "authFailed" || next.state === "stopped" || next.state === "missing") {
          break;
        }
      }
      await refetchLaunch();
    } catch (e) {
      setRuntimeErr(explain(e, "error.engineLogin"));
    } finally {
      setLoginBusy(false);
    }
  };

  createEffect(() => {
    if (hydrated()) return;
    const data = launchData();
    if (data) {
      setMode(data.mode);
      setInitialMode(data.mode);
      const ver = data.apiVersion ?? "v1";
      setApiVersion(ver);
      setInitialApiVersion(ver);
      setRuntime(data.runtime);
      setHydrated(true);
    } else if (launch.error) {
      setHydrated(true);
    }
  });

  const pickMode = async (next: OpencodeLaunchMode) => {
    if (next === mode()) return;
    const previous = mode();
    setHydrated(true);
    setMode(next);
    setSaveErr("");
    try {
      await saveOpencodeMode(next);
      await refetchLaunch();
    } catch (e) {
      setMode(previous);
      setSaveErr(explain(e, "error.engineSave"));
    }
  };

  const pickApiVersion = async (next: OpencodeApiVersion) => {
    if (next === apiVersion()) return;
    const previous = apiVersion();
    setApiVersion(next);
    setSaveErr("");
    try {
      await saveOpencodeMode(mode(), next);
      await refetchLaunch();
      if (inDesktopShell()) await checkRuntime();
      else setRuntime(launchData()?.runtime);
    } catch (e) {
      setApiVersion(previous);
      setSaveErr(explain(e, "error.engineSave"));
    }
  };

  const parked = () => launchData()?.state === "authRequired" || launchData()?.state === "authFailed";

  return (
    <Show when={shown()}>
      <div>
        <div class="px-4 py-3">
          <div class="flex flex-col gap-2.5 @min-[560px]/main:flex-row @min-[560px]/main:items-center @min-[560px]/main:gap-3">
            <div class="flex shrink-0 items-center gap-2.5">
              <span aria-hidden="true" class={`size-1.5 shrink-0 rounded-full ${runtimeTone()}`} />
              <Show when={engineConnection()?.color !== undefined}>
                <span
                  class="h-3.5 w-[3px] shrink-0 rounded-full"
                  style={{ "background-color": sourceColor(engineConnection()!.color!) }}
                  data-source-color={engineConnection()!.color}
                />
              </Show>
              <span class="text-sm font-medium">OpenCode</span>
              <span class="whitespace-nowrap rounded-sm bg-secondary/60 px-1.5 py-0.5 text-2xs text-muted-foreground">
                {t("settings.engine.managedBadge")}
              </span>
            </div>

            <span class="min-w-0 truncate text-2xs text-muted-foreground @min-[560px]/main:flex-1">
              {runtimeState()}
              <Show when={mode() !== "external" && runtime()?.version}>
                <span class="font-mono"> · v{runtime()!.version}</span>
              </Show>
            </span>

            <div class="flex shrink-0 flex-wrap items-center gap-2">
              <Show when={engineConnection() && live().length > 1 ? engineConnection() : undefined}>
                {(conn) => (
                  <Show
                    when={props.conns.newSessionConnection() !== conn().id}
                    fallback={
                      <Tip label={t("settings.backends.useForNewHint")}>
                        <span class="text-2xs text-muted-foreground">{t("sidebar.backend.newTarget")}</span>
                      </Tip>
                    }
                  >
                    <Tip label={t("settings.backends.useForNewHint")}>
                      <Button size="sm" variant="quiet" onClick={() => props.conns.chooseNewConn(conn().id)}>
                        {t("settings.backends.useForNew")}
                      </Button>
                    </Tip>
                  </Show>
                )}
              </Show>

              <Show when={hydrated() && mode() !== "external" && !parked()}>
                <Show when={restartArmed() && !restarting()}>
                  <Button
                    type="button"
                    size="sm"
                    variant="quiet"
                    onClick={disarmRestart}
                  >
                    {t("confirm.cancel")}
                  </Button>
                </Show>
                <Tip
                  label={
                    !restarting() && launchData()?.state === "running"
                      ? t("settings.opencode.restartHint")
                      : ""
                  }
                >
                  <Button
                    type="button"
                    size="sm"
                    variant={
                      !restarting() && launchData()?.state === "running" && restartArmed()
                        ? "destructive"
                        : "outline"
                    }
                    class="gap-1.5"
                    aria-busy={Boolean(restarting())}
                    disabled={runtimeBusy() || !inDesktopShell()}
                    onClick={() => (launchData()?.state === "running" ? armRestart() : void restartRuntime())}
                  >
                    <Show when={restarting()}>
                      <Icon name="refresh" class="size-3.5 motion-safe:animate-spin" />
                    </Show>
                    {restarting() === "restart"
                      ? `${t("settings.opencode.state.restarting")}…`
                      : restarting() === "start"
                        ? `${t("settings.opencode.state.starting")}…`
                        : launchData()?.state === "running"
                          ? restartArmed()
                            ? t("settings.opencode.restartConfirm")
                            : t("settings.opencode.restart")
                          : t("settings.opencode.start")}
                  </Button>
                </Tip>
              </Show>

              <Button
                type="button"
                size="sm"
                variant="quiet"
                class="gap-1"
                aria-expanded={showPanel()}
                onClick={() => setSettingsOpen((open) => !open)}
              >
                {t("settings.engine.configure")}
                <Icon
                  name="chevron"
                  class={`size-2.5 transition-transform ${showPanel() ? "" : "-rotate-90"}`}
                />
              </Button>
            </div>
          </div>

          <Show when={runtimeNote()}>
            <p class="mt-1.5 flex items-center gap-1.5 text-2xs text-muted-foreground">
              <Icon name="check" class="size-3 shrink-0" />
              {runtimeNote()}
            </p>
          </Show>
          <Show when={saveErr()}>
            <p class="mt-1.5 flex items-center gap-1.5 text-2xs text-destructive">
              <Icon name="alert" class="size-3 shrink-0" />
              {saveErr()}
            </p>
          </Show>
          <Show when={engineConnection()?.plugins === false}>
            <p class="mt-1.5 flex items-start gap-1.5 text-2xs leading-4 text-muted-foreground">
              <Icon name="alert" class="mt-0.5 size-3 shrink-0" />
              {t("settings.opencode.pluginsMissing")}
            </p>
          </Show>
          <Show when={engineConnection() && props.hasSchemaDrift?.(engineConnection()!)}>
            <p class="mt-1.5 text-2xs leading-4 text-muted-foreground">
              {t("settings.backends.schemaDrift")}
            </p>
          </Show>
          <Show when={!showPanel() && compatibility()?.status === "outdated"}>
            <p class="mt-1.5 flex items-start gap-1.5 text-2xs leading-4 text-muted-foreground">
              <Icon name="alert" class="mt-0.5 size-3 shrink-0" />
              <span>{compatNotice()}</span>
            </p>
          </Show>
          <Show when={hydrated() && mode() !== "external" && launchData()?.state === "missing"}>
            <p class="mt-1.5 flex items-center gap-1.5 text-2xs text-muted-foreground">
              <Icon name="alert" class="size-3 shrink-0" />
              {t("settings.opencode.missing")}{" "}
              <a
                href="https://opencode.ai"
                target="_blank"
                rel="noreferrer"
                class="underline decoration-border underline-offset-2 transition-colors hover:text-foreground"
              >
                {t("settings.opencode.install")}
              </a>
            </p>
          </Show>

          <Show when={hydrated() && mode() !== "external" && parked()}>
            <div class="mt-3 border-t border-border/50 pt-3">
              <Row
                label={t("settings.opencode.login")}
                hint={t("settings.opencode.loginHint")}
                note={
                  <Show when={launchData()?.state === "authFailed"}>
                    <p class="mt-1.5 flex items-center gap-1.5 text-2xs text-destructive">
                      <Icon name="alert" class="size-3 shrink-0" />
                      {t("settings.opencode.loginFailed")}
                    </p>
                  </Show>
                }
              >
                <div class="flex w-full flex-col items-stretch gap-2">
                  <TextFieldInput
                    size="sm"
                    value={loginUser()}
                    onInput={(e) => setLoginUser(e.currentTarget.value)}
                    class="bg-background"
                    placeholder={t("settings.opencode.loginUser")}
                    aria-label={t("settings.opencode.loginUser")}
                    autocomplete="username"
                  />
                  <TextFieldInput
                    size="sm"
                    type="password"
                    value={loginPass()}
                    onInput={(e) => setLoginPass(e.currentTarget.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void submitLogin();
                    }}
                    class="bg-background"
                    placeholder={t("settings.opencode.loginPass")}
                    aria-label={t("settings.opencode.loginPass")}
                    autocomplete="current-password"
                  />
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={loginBusy() || !loginUser().trim() || !loginPass() || !inDesktopShell()}
                    onClick={() => void submitLogin()}
                  >
                    {loginBusy() ? t("settings.opencode.loginBusy") : t("settings.opencode.loginSubmit")}
                  </Button>
                </div>
              </Row>
            </div>
          </Show>
        </div>

        <Collapsible open={showPanel()}>
          <div class="divide-y divide-border/50 border-t border-border/55 bg-secondary/15 px-4">
            <Row
              label={t("settings.opencode.mode")}
              hint={mode() === "embed" ? t("settings.opencode.modeOn") : t("settings.opencode.modeOff")}
              note={
                <Show when={modeDirty()}>
                  <p class="mt-1.5 text-2xs leading-4 text-muted-foreground">
                    {t("settings.opencode.apply")}
                  </p>
                </Show>
              }
            >
              <Switch
                checked={mode() === "embed"}
                aria-label={t("settings.opencode.mode")}
                onChange={(on) => void pickMode(on ? "embed" : "external")}
              />
            </Row>

            <Show when={hydrated() && mode() !== "external"}>
              <Row
                label={t("settings.opencode.apiVersion")}
                hint={t("settings.opencode.apiVersionHint")}
                note={
                  <Show when={apiVersionDirty()}>
                    <p class="mt-1.5 text-2xs leading-4 text-muted-foreground">
                      {t("settings.opencode.restartRequired")}
                    </p>
                  </Show>
                }
              >
                <Segmented
                  label={t("settings.opencode.apiVersion")}
                  value={apiVersion()}
                  options={[
                    { id: "v1", label: "v1" },
                    { id: "v2", label: "v2" },
                  ]}
                  onChange={(next) => void pickApiVersion(next as OpencodeApiVersion)}
                />
              </Row>

              <Row
                label={t("settings.opencode.bin")}
                hint={`${t("settings.opencode.source")}: ${runtimeSource()}`}
                note={
                  <>
                    <p class="mt-1.5 max-w-full">
                      <code
                        class="block max-w-full truncate rounded-sm bg-secondary/70 px-1.5 py-0.5 font-mono text-2xs text-foreground"
                        title={runtime()?.bin ?? ""}
                      >
                        {runtime()?.bin ?? (runtime() ? t("settings.opencode.binMissing") : "—")}
                      </code>
                    </p>
                    <Show when={runtime()}>
                      <p class="mt-1.5 text-2xs text-muted-foreground">
                        {t("settings.opencode.version")}{" "}
                        <span class="font-mono">{runtime()?.version ?? "—"}</span>
                        <Show when={runtime()?.checked_at}>
                          {" · "}
                          {t("settings.opencode.checkedAt", { at: stamp(runtime()!.checked_at! * 1000) })}
                        </Show>
                      </p>
                    </Show>
                    <Show when={compatNotice()}>
                      <p class="mt-1.5 flex items-start gap-1.5 text-2xs leading-4 text-muted-foreground">
                        <Show
                          when={
                            compatibility()?.status === "outdated" ||
                            compatibility()?.status === "major_mismatch"
                          }
                        >
                          <Icon name="alert" class="mt-0.5 size-3 shrink-0" />
                        </Show>
                        <span>{compatNotice()}</span>
                      </p>
                    </Show>
                    <Show when={!inDesktopShell()}>
                      <p class="mt-1.5 flex items-center gap-1.5 text-2xs leading-4 text-muted-foreground">
                        {t("settings.opencode.desktopOnly")}
                      </p>
                    </Show>
                    <Show when={runtime()?.source === "env"}>
                      <p class="mt-1.5 text-2xs leading-4 text-muted-foreground">
                        {t("settings.opencode.envHint")}
                      </p>
                    </Show>
                    <Show when={runtimeErr()}>
                      <p class="mt-1.5 flex items-center gap-1.5 text-2xs text-destructive">
                        <Icon name="alert" class="size-3 shrink-0" />
                        {runtimeErr()}
                      </p>
                    </Show>
                    <Show when={runtime()?.error}>
                      <p class="mt-1.5 flex items-center gap-1.5 text-2xs text-destructive">
                        <Icon name="alert" class="size-3 shrink-0" />
                        {runtimeErrorText(runtime()?.error)}
                      </p>
                    </Show>
                  </>
                }
              >
                <div class="flex flex-wrap items-center justify-end gap-2">
                  <Button
                    type="button"
                    size="sm"
                    disabled={runtimeBusy() || !inDesktopShell()}
                    onClick={() => void pickRuntime()}
                  >
                    {t("settings.opencode.chooseBin")}
                  </Button>
                  <Tip label={checkLabel()}>
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="outline"
                      aria-label={checkLabel()}
                      aria-busy={checkFeedback.refreshing()}
                      disabled={runtimeBusy() || checkFeedback.refreshing() || !inDesktopShell()}
                      onClick={() => void recheckRuntime()}
                    >
                      <Show
                        when={checkFeedback.refreshed()}
                        fallback={
                          <Icon
                            name="refresh"
                            class={cn("size-3.5", checkFeedback.refreshing() && "motion-safe:animate-spin")}
                          />
                        }
                      >
                        <Icon name="check" class="size-3.5 text-status-active" />
                      </Show>
                    </Button>
                  </Tip>
                  <Show when={runtime()?.source === "setting"}>
                    <Tip label={t("settings.opencode.clearBin")}>
                      <Button
                        type="button"
                        size="icon-sm"
                        variant="outline"
                        aria-label={t("settings.opencode.clearBin")}
                        disabled={runtimeBusy() || !inDesktopShell()}
                        onClick={() => void clearRuntime()}
                      >
                        <Icon name="x" class="size-3.5" />
                      </Button>
                    </Tip>
                  </Show>
                </div>
              </Row>
            </Show>
          </div>
        </Collapsible>
      </div>
    </Show>
  );
}
