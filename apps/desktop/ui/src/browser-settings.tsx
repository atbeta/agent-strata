// The reader's side of the Chrome browser plugin.
//
// Pairing, which tabs are shared, and the revoke buttons all live on the
// plugin's own routes. This page shows the same state the bridge is enforcing,
// organised into focused settings cards that keep one-time installation steps
// out of the way once the extension is connected.

import { createEffect, createRenderEffect, createSignal, For, onCleanup, Show } from "solid-js";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import {
  CHROME_EXTENSION_STORE_URL,
  cancelPairingCode,
  chromeExtensionFolder,
  createBrowserGrant,
  createPairingCode,
  openChromeExtensionFolder,
  readBrowserState,
  revokeBrowserClient,
  revokeBrowserGrant,
  setBrowserAccessMode,
  stopAllBrowser,
  updateBrowserGrant,
  type BrowserAccessMode,
  type BrowserGrant,
  type BrowserState,
  type BrowserTab,
} from "./browser-api";
import { copyText } from "./clipboard";
import { t } from "./i18n";
import { Icon } from "./icons";
import { registryVersion } from "./plugin-registry";
import { Card, Row, Segmented } from "./settings-blocks";
import { inDesktopShell } from "./shell";

function messageOf(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

function tabKey(tab: BrowserTab): string {
  return `${tab.clientId}:${tab.tabId}`;
}

function when(ms: number | undefined): string {
  if (!ms) return "—";
  try {
    return new Intl.DateTimeFormat(undefined, { dateStyle: "short", timeStyle: "short" }).format(new Date(ms));
  } catch {
    return new Date(ms).toLocaleString();
  }
}

const STATUS_KEY = {
  active: "plugin.browser.grantStatusActive",
  paused: "plugin.browser.grantStatusPaused",
  blocked: "plugin.browser.grantStatusBlocked",
} as const;

export function BrowserSettings(props: {
  disabled?: boolean;
  onEnable?: () => void;
  onChanged?: () => void | Promise<void>;
}) {
  const [state, setState] = createSignal<BrowserState | undefined>(undefined);
  const [loading, setLoading] = createSignal(true);
  const [loadError, setLoadError] = createSignal("");
  const [error, setError] = createSignal("");
  const [busy, setBusy] = createSignal("");
  const [newTab, setNewTab] = createSignal("");
  const [extensionPath, setExtensionPath] = createSignal("");
  const [extensionError, setExtensionError] = createSignal("");
  const [copied, setCopied] = createSignal(false);
  const [pairingCopied, setPairingCopied] = createSignal(false);
  /** Undefined until the user toggles the install disclosure; defaults to open while disconnected. */
  const [installOpen, setInstallOpen] = createSignal<boolean | undefined>(undefined);
  const [now, setNow] = createSignal(Date.now());
  let installDetails: HTMLDetailsElement | undefined;
  let loadToken = 0;
  let lastStateJson = "";
  let pairingCopyTimer: ReturnType<typeof setTimeout> | undefined;

  const isInstallOpen = () => installOpen() ?? !(state()?.connected ?? false);

  createRenderEffect(() => {
    const open = isInstallOpen();
    if (installDetails) installDetails.open = open;
  });

  const load = async (quiet = false): Promise<void> => {
    const token = ++loadToken;
    if (!quiet) setLoading(true);
    try {
      const next = await readBrowserState();
      if (token !== loadToken) return;
      const serialized = JSON.stringify(next);
      if (serialized !== lastStateJson) {
        lastStateJson = serialized;
        setState(next);
      }
      setLoadError("");
    } catch (reason) {
      if (token !== loadToken) return;
      if (!quiet) setLoadError(messageOf(reason));
    } finally {
      if (token === loadToken) setLoading(false);
    }
  };

  createEffect(() => {
    registryVersion();
    if (props.disabled) {
      loadToken += 1;
      lastStateJson = "";
      setState(undefined);
      setLoading(false);
      setLoadError("");
      return;
    }
    void load(lastStateJson.length > 0);
  });

  createEffect(() => {
    if (props.disabled) return;
    if (!inDesktopShell()) return;
    let cancelled = false;
    void chromeExtensionFolder()
      .then((path) => {
        if (cancelled) return;
        setExtensionError("");
        setExtensionPath(path ?? "");
      })
      .catch((reason: unknown) => {
        if (!cancelled) setExtensionError(messageOf(reason));
      });
    onCleanup(() => {
      cancelled = true;
    });
  });

  const copyExtensionPath = async (): Promise<void> => {
    if (await copyText(extensionPath())) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }
  };

  const formatPairingCode = (code: string): string => `${code.slice(0, 4)}-${code.slice(4)}`;

  const copyPairingCode = async (code: string): Promise<void> => {
    if (await copyText(formatPairingCode(code))) {
      setPairingCopied(true);
      clearTimeout(pairingCopyTimer);
      pairingCopyTimer = setTimeout(() => setPairingCopied(false), 1500);
    }
  };

  createEffect<string | undefined>((prev) => {
    const next = state()?.pairingCode?.code;
    if (prev !== next) {
      clearTimeout(pairingCopyTimer);
      setPairingCopied(false);
    }
    return next;
  });

  onCleanup(() => clearTimeout(pairingCopyTimer));

  createEffect(() => {
    if (props.disabled) return;
    const timer = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      void load(true);
    }, 2000);
    onCleanup(() => clearInterval(timer));
  });

  // Tick the pairing-code countdown only while a code is on screen.
  createEffect(() => {
    if (!state()?.pairingCode) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    onCleanup(() => clearInterval(timer));
  });

  const freeTabs = () => (state()?.tabs ?? []).filter((tab) => !tab.page);
  // Shared grants are managed by the shared-mode summary, but one that got
  // blocked still needs a visible Retry/Release card here.
  const visibleGrants = () =>
    (state()?.grants ?? []).filter((grant) => grant.createdBy !== "shared" || grant.status !== "active");
  const sharedCount = () => (state()?.grants ?? []).filter((grant) => grant.createdBy === "shared").length;

  createEffect(() => {
    const current = state();
    if (!current) return;
    const tabs = current.tabs.filter((tab) => !tab.page);
    if (!tabs.some((tab) => tabKey(tab) === newTab())) setNewTab(tabs[0] ? tabKey(tabs[0]) : "");
  });

  const act = async (name: string, run: () => Promise<unknown>): Promise<void> => {
    if (busy()) return;
    setBusy(name);
    setError("");
    try {
      await run();
      await load(true);
      void props.onChanged?.();
    } catch (reason) {
      setError(messageOf(reason));
    } finally {
      setBusy("");
    }
  };

  const grantPage = async (): Promise<void> => {
    const tab = freeTabs().find((candidate) => tabKey(candidate) === newTab());
    if (!tab) return;
    await createBrowserGrant({ clientId: tab.clientId, tabId: tab.tabId });
  };

  const patchGrant = (grant: BrowserGrant, change: Parameters<typeof updateBrowserGrant>[1]) =>
    act(grant.id, () => updateBrowserGrant(grant.id, change));

  const switchMode = (next: string) => {
    const current = state();
    if (!current || busy()) return;
    const mode: BrowserAccessMode = next === "shared" ? "shared" : "strict";
    if (current.accessMode === mode) return;
    void act(`mode-${mode}`, () => setBrowserAccessMode(mode));
  };

  const statusSummary = (current: BrowserState): string => {
    if (!current.paired) return t("plugin.browser.unpairedSummary");
    if (!current.connected) return t("plugin.browser.offlineSummary");
    if (current.accessMode === "shared") {
      return sharedCount() > 0
        ? t("plugin.browser.connectedSharedSummary", { n: sharedCount() })
        : t("plugin.browser.sharedEmpty");
    }
    return t("plugin.browser.connectedStrictSummary", { n: visibleGrants().length });
  };

  return (
    <div class="flex flex-col gap-4">
      <Show when={props.disabled}>
        <Card class="py-1">
          <EmptyState
            icon="globe"
            layout="inline"
            title={t("plugin.browser.disabled")}
            action={
              props.onEnable ? (
                <Button type="button" size="xs" variant="outline" onClick={() => props.onEnable?.()}>
                  {t("plugin.browser.enableAgain")}
                </Button>
              ) : undefined
            }
          />
        </Card>
      </Show>

      <Show when={!props.disabled && loading()}>
        <Card>
          <p role="status" class="py-3.5 text-2xs leading-4 text-muted-foreground">
            {t("plugin.browser.loading")}
          </p>
        </Card>
      </Show>

      <Show when={!props.disabled && loadError()}>
        {(message) => (
          <Card class="py-1">
            <EmptyState
              icon="alert"
              tone="danger"
              layout="inline"
              title={message()}
              action={
                <Button type="button" size="xs" variant="outline" onClick={() => void load()}>
                  {t("common.retry")}
                </Button>
              }
            />
          </Card>
        )}
      </Show>

      <Show when={!props.disabled && state()}>
        {(current) => (
          <>
            <Show when={error()}>
              <div
                role="alert"
                class="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-2xs leading-4 text-destructive"
              >
                <Icon name="alert" class="mt-0.5 size-3.5 shrink-0" />
                <span class="min-w-0 flex-1 break-words">{error()}</span>
              </div>
            </Show>

            {/* 1. Connection overview & emergency stop */}
            <Card>
              <div class="flex flex-col gap-3 py-3.5 @min-[560px]/main:flex-row @min-[560px]/main:items-center @min-[560px]/main:justify-between">
                <div class="min-w-0">
                  <div class="flex items-center gap-2 text-sm font-medium text-foreground">
                    <span
                      class={`inline-block size-2 shrink-0 rounded-full ${
                        current().connected
                          ? "bg-emerald-500"
                          : current().paired
                            ? "bg-amber-500"
                            : "bg-muted-foreground/50"
                      }`}
                      aria-hidden="true"
                    />
                    <span>
                      {current().connected
                        ? t("plugin.browser.connected")
                        : current().paired
                          ? t("plugin.browser.pairedNotConnected")
                          : t("plugin.browser.notPaired")}
                    </span>
                  </div>
                  <p class="mt-1 text-2xs leading-4 text-muted-foreground">{statusSummary(current())}</p>
                </div>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  class={
                    current().grants.length > 0
                      ? "shrink-0 border-destructive/40 text-destructive hover:bg-destructive/10"
                      : "shrink-0"
                  }
                  title={t("plugin.browser.stopAllHint")}
                  disabled={!!busy() || current().grants.length === 0}
                  onClick={() => void act("stop-all", stopAllBrowser)}
                >
                  <Icon name="stop" class="size-3" />
                  {t("plugin.browser.stopAll")}
                </Button>
              </div>
            </Card>

            {/* 2. Authorization mode, pairing & collapsible install guide */}
            <Card>
              <Row
                label={t("plugin.browser.modeTitle")}
                hint={t(
                  current().accessMode === "shared"
                    ? "plugin.browser.modeSharedHint"
                    : "plugin.browser.modeStrictHint",
                )}
                controlClass="w-auto"
              >
                <Segmented
                  label={t("plugin.browser.modeTitle")}
                  value={current().accessMode}
                  options={[
                    { id: "strict", label: t("plugin.browser.modeStrict") },
                    { id: "shared", label: t("plugin.browser.modeShared") },
                  ]}
                  onChange={switchMode}
                />
              </Row>

              <div class="py-[var(--settings-row-y)]">
                <div class="flex flex-col gap-3 @min-[560px]/main:flex-row @min-[560px]/main:items-start @min-[560px]/main:justify-between @min-[560px]/main:gap-6">
                  <div class="min-w-0">
                    <div class="text-sm font-medium text-foreground">{t("plugin.browser.pairingTitle")}</div>
                    <p class="mt-0.5 text-2xs leading-4 text-muted-foreground">{t("plugin.browser.pairingHint")}</p>
                  </div>
                  <div class="flex shrink-0 flex-wrap items-center gap-2">
                    <Show
                      when={current().pairingCode}
                      fallback={
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={!!busy()}
                          onClick={() => void act("pair", createPairingCode)}
                        >
                          {t("plugin.browser.pairingGenerate")}
                        </Button>
                      }
                    >
                      {(pairing) => (
                        <>
                          <button
                            type="button"
                            class="group inline-flex cursor-pointer items-center gap-2 rounded-md border border-border bg-background px-2.5 py-1 font-mono text-sm font-semibold tracking-widest text-foreground transition-colors hover:border-foreground/25 hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            title={pairingCopied() ? t("plugin.browser.pairingCopied") : t("plugin.browser.pairingCopy")}
                            aria-label={
                              pairingCopied() ? t("plugin.browser.pairingCopied") : t("plugin.browser.pairingCopy")
                            }
                            onClick={() => void copyPairingCode(pairing().code)}
                          >
                            <span>{formatPairingCode(pairing().code)}</span>
                            <Icon
                              name={pairingCopied() ? "check" : "copy"}
                              class={`size-3.5 shrink-0 transition-colors ${
                                pairingCopied()
                                  ? "text-emerald-500"
                                  : "text-muted-foreground group-hover:text-foreground"
                              }`}
                            />
                          </button>
                          <Show when={pairingCopied()}>
                            <span class="text-2xs text-emerald-600 dark:text-emerald-400">
                              {t("plugin.browser.pairingCopied")}
                            </span>
                          </Show>
                          <span class="text-2xs tabular-nums text-muted-foreground">
                            {t("plugin.browser.pairingSecondsLeft", {
                              seconds: Math.max(0, Math.ceil((pairing().expiresAt - now()) / 1000)),
                            })}
                          </span>
                          <Button
                            type="button"
                            size="xs"
                            variant="quiet"
                            disabled={!!busy()}
                            onClick={() => void act("cancel-pair", cancelPairingCode)}
                          >
                            {t("plugin.browser.pairingCancel")}
                          </Button>
                        </>
                      )}
                    </Show>
                  </div>
                </div>

                <Show when={current().clients.length > 0}>
                  <ul class="mt-3 flex flex-col gap-1.5">
                    <For each={current().clients}>
                      {(client) => (
                        <li class="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-background/70 px-2.5 py-1.5 text-2xs">
                          <span class="flex min-w-0 flex-1 items-center gap-2">
                            <span
                              class={`size-1.5 shrink-0 rounded-full ${
                                client.connected ? "bg-emerald-500" : "bg-muted-foreground/45"
                              }`}
                              aria-hidden="true"
                            />
                            <span class="font-medium text-foreground">{t("plugin.browser.clientLabel")}</span>
                            <span class="truncate text-muted-foreground">
                              {client.extensionVersion ? `v${client.extensionVersion} · ` : ""}
                              {client.connected ? t("plugin.browser.clientOnline") : t("plugin.browser.clientOffline")}
                              {!client.connected && client.lastSeenAt ? ` · ${when(client.lastSeenAt)}` : ""}
                            </span>
                          </span>
                          <Button
                            type="button"
                            size="xs"
                            variant="quiet"
                            class="text-muted-foreground hover:text-destructive"
                            disabled={!!busy()}
                            onClick={() =>
                              void act(`revoke-client-${client.id}`, () => revokeBrowserClient(client.id))
                            }
                          >
                            {t("plugin.browser.clientRevoke")}
                          </Button>
                        </li>
                      )}
                    </For>
                  </ul>
                </Show>
              </div>

              {/* Progressive disclosure: open by default until connected, quiet row afterward */}
              <details
                ref={(el) => {
                  installDetails = el;
                  el.open = isInstallOpen();
                }}
                class="group py-[var(--settings-row-y)]"
              >
                <summary
                  class="flex cursor-pointer list-none items-center justify-between gap-3 select-none [&::-webkit-details-marker]:hidden"
                  onClick={(event) => {
                    event.preventDefault();
                    setInstallOpen(!isInstallOpen());
                  }}
                >
                  <div class="min-w-0">
                    <div class="text-sm font-medium text-foreground">{t("plugin.browser.installTitle")}</div>
                    <p class="mt-0.5 text-2xs leading-4 text-muted-foreground">
                      {t("plugin.browser.installCollapsedHint")}
                    </p>
                  </div>
                  <Icon
                    name="chevron"
                    class="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180"
                  />
                </summary>
                <div class="mt-3 flex flex-col gap-2.5 text-2xs leading-4 text-muted-foreground">
                  <p>{t("plugin.browser.installHint")}</p>
                  <ol class="list-decimal space-y-1 pl-5">
                    <li>{t("plugin.browser.installStep1")}</li>
                    <li>{t("plugin.browser.installStep2")}</li>
                    <li>{t("plugin.browser.installStep3")}</li>
                  </ol>
                  <Show
                    when={extensionPath()}
                    fallback={
                      <p>
                        {inDesktopShell()
                          ? extensionError()
                            ? t("plugin.browser.installFailed", { error: extensionError() })
                            : t("plugin.browser.installLoading")
                          : t("plugin.browser.installUnavailable")}
                      </p>
                    }
                  >
                    <div class="flex flex-col gap-2 @min-[560px]/main:flex-row @min-[560px]/main:items-center">
                      <code class="min-w-0 flex-1 break-all rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-2xs text-foreground">
                        {extensionPath()}
                      </code>
                      <div class="flex shrink-0 items-center gap-1.5">
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          onClick={() =>
                            void openChromeExtensionFolder().catch((reason: unknown) => setError(messageOf(reason)))
                          }
                        >
                          {t("plugin.browser.installOpen")}
                        </Button>
                        <Button type="button" size="xs" variant="outline" onClick={() => void copyExtensionPath()}>
                          {copied() ? t("plugin.browser.installCopied") : t("plugin.browser.installCopy")}
                        </Button>
                      </div>
                    </div>
                  </Show>
                  <Show when={CHROME_EXTENSION_STORE_URL}>
                    <a
                      href={CHROME_EXTENSION_STORE_URL}
                      target="_blank"
                      rel="noreferrer"
                      class="w-fit font-medium text-primary underline underline-offset-2"
                    >
                      {t("plugin.browser.installStore")}
                    </a>
                  </Show>
                  <p>{t("plugin.browser.installAfterUpdate")}</p>
                </div>
              </details>
            </Card>

            {/* 3. Authorized pages & quick handoff picker */}
            <Card>
              <div class="flex flex-col gap-3 py-3.5">
                <div class="flex items-center justify-between gap-2">
                  <h4 class="text-sm font-medium text-foreground">
                    {t("plugin.browser.grantTitle", { n: visibleGrants().length })}
                  </h4>
                </div>

                <Show when={current().accessMode === "shared"}>
                  <div class="rounded-md border border-border bg-background/70 px-3 py-2 text-2xs leading-4 text-muted-foreground">
                    <div class="font-medium text-foreground">{t("plugin.browser.sharedTitle")}</div>
                    <div class="mt-0.5">
                      {sharedCount() > 0
                        ? t("plugin.browser.sharedSummary", { n: sharedCount() })
                        : t("plugin.browser.sharedEmpty")}
                    </div>
                    <div class="mt-0.5">{t("plugin.browser.sharedStopHint")}</div>
                  </div>
                </Show>

                <Show when={current().accessMode === "strict"}>
                  <Show
                    when={freeTabs().length > 0}
                    fallback={
                      <Show when={visibleGrants().length > 0}>
                        <p class="text-2xs leading-4 text-muted-foreground">{t("plugin.browser.newGrantNoTabs")}</p>
                      </Show>
                    }
                  >
                    <div class="flex flex-col gap-2 @min-[560px]/main:flex-row @min-[560px]/main:items-center">
                      <select
                        aria-label={t("plugin.browser.newGrantTab")}
                        class="h-8 min-w-0 flex-1 rounded-md border border-border bg-background px-2 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        value={newTab()}
                        onChange={(event) => setNewTab(event.currentTarget.value)}
                      >
                        <For each={freeTabs()}>
                          {(tab) => (
                            <option value={tabKey(tab)}>
                              {tab.title || t("plugin.browser.untitled")} — {tab.url}
                            </option>
                          )}
                        </For>
                      </select>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        class="shrink-0"
                        disabled={!!busy()}
                        onClick={() => void act("new-grant", grantPage)}
                      >
                        {busy() === "new-grant" ? t("plugin.browser.newGrantBusy") : t("plugin.browser.newGrantButton")}
                      </Button>
                    </div>
                  </Show>
                </Show>

                <Show when={visibleGrants().length === 0 && current().accessMode !== "shared"}>
                  <EmptyState
                    icon="globe"
                    layout="inline"
                    title={t("plugin.browser.grantEmpty")}
                    description={freeTabs().length === 0 ? t("plugin.browser.newGrantNoTabs") : undefined}
                  />
                </Show>

                <Show when={visibleGrants().length > 0}>
                  <ul class="divide-y divide-border rounded-md border border-border bg-background/60">
                    <For each={visibleGrants()}>
                      {(grant) => (
                        <li class="flex flex-col gap-2 px-3 py-2.5 @min-[560px]/main:flex-row @min-[560px]/main:items-center @min-[560px]/main:justify-between">
                          <div class="min-w-0 flex-1">
                            <div class="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                              <span class="truncate text-sm font-medium text-foreground">
                                {grant.title || t("plugin.browser.untitled")}
                              </span>
                              <span
                                class={`text-2xs ${
                                  grant.status === "active"
                                    ? "text-emerald-600 dark:text-emerald-400"
                                    : "text-amber-600 dark:text-amber-400"
                                }`}
                              >
                                {t(STATUS_KEY[grant.status])}
                                {grant.createdBy === "agent" ? ` · ${t("plugin.browser.createdByAgent")}` : ""}
                              </span>
                            </div>
                            <div class="mt-0.5 truncate font-mono text-2xs text-muted-foreground">{grant.url}</div>
                            <div class="mt-0.5 text-2xs text-muted-foreground">
                              {t("plugin.browser.grantShared")}
                              {" · "}
                              {t("plugin.browser.grantLastUsed", { time: when(grant.lastUsedAt) })}
                            </div>
                            <Show when={grant.reason}>
                              <div class="mt-1 text-2xs leading-4 text-amber-600 dark:text-amber-400">{grant.reason}</div>
                            </Show>
                          </div>
                          <div class="flex shrink-0 items-center gap-1.5">
                            <Show when={grant.status === "blocked"}>
                              <Button
                                type="button"
                                size="xs"
                                variant="outline"
                                disabled={!!busy()}
                                onClick={() => void patchGrant(grant, { retry: true })}
                              >
                                {t("plugin.browser.grantRetry")}
                              </Button>
                            </Show>
                            <Button
                              type="button"
                              size="xs"
                              variant="outline"
                              disabled={!!busy()}
                              onClick={() => void act(grant.id, () => revokeBrowserGrant(grant.id))}
                            >
                              {t("plugin.browser.grantRelease")}
                            </Button>
                          </div>
                        </li>
                      )}
                    </For>
                  </ul>
                </Show>
              </div>
            </Card>

            <p class="flex items-start gap-2 px-1 text-2xs leading-4 text-muted-foreground">
              <Icon name="shield" class="mt-0.5 size-3.5 shrink-0" />
              <span>{t("plugin.browser.privacy")}</span>
            </p>
          </>
        )}
      </Show>
    </div>
  );
}
