// The reader's side of the Chrome browser plugin.
//
// Pairing, which sessions may use which tab, and the revoke buttons all live
// on the plugin's own routes. This page shows the same state the bridge is
// enforcing, so a button here and a tool call are never looking at two
// different answers.

import { createEffect, createSignal, For, onCleanup, Show } from "solid-js";
import { Button } from "@/components/ui/button";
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
import { inDesktopShell } from "./shell";
import { registryVersion } from "./plugin-registry";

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
  let loadToken = 0;

  const load = async (quiet = false): Promise<void> => {
    const token = ++loadToken;
    if (!quiet) setLoading(true);
    try {
      const next = await readBrowserState();
      if (token !== loadToken) return;
      setState(next);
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
      setState(undefined);
      setLoading(false);
      setLoadError("");
      return;
    }
    void load();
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

  createEffect(() => {
    if (props.disabled) return;
    const timer = setInterval(() => void load(true), 2000);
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

  return (
    <div class="rounded-lg border border-border bg-muted/20 p-4">
      <p class="text-muted-foreground">{t("plugin.browser.title")}</p>

      <Show when={props.disabled}>
        <p class="mt-2 text-2xs leading-4 text-muted-foreground">{t("plugin.browser.disabled")}</p>
        <Show when={props.onEnable}>
          <Button type="button" size="xs" variant="outline" class="mt-2" onClick={() => props.onEnable?.()}>
            {t("plugin.browser.enableAgain")}
          </Button>
        </Show>
      </Show>

      <Show when={!props.disabled && loading()}>
        <p role="status" class="mt-2 text-2xs leading-4 text-muted-foreground">
          {t("plugin.browser.loading")}
        </p>
      </Show>

      <Show when={!props.disabled && loadError()}>
        {(message) => (
          <div role="alert" class="mt-2 flex flex-wrap items-center gap-2 text-2xs leading-4 text-destructive">
            <span>{message()}</span>
            <Button type="button" size="xs" variant="outline" onClick={() => void load()}>
              {t("common.retry")}
            </Button>
          </div>
        )}
      </Show>

      <Show when={!props.disabled && state()}>
        {(current) => (
          <div class="mt-2 flex flex-col gap-5">
            <Show when={error()}>
              <p role="alert" class="rounded-md border border-destructive/40 bg-destructive/10 px-2 py-1.5 text-2xs leading-4 text-destructive">
                {error()}
              </p>
            </Show>

            {/* Connection state */}
            <div class="flex flex-col gap-1">
              <div class="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
                <span
                  class={`inline-block size-2 rounded-full ${current().connected ? "bg-emerald-500" : current().paired ? "bg-amber-500" : "bg-muted-foreground"}`}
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
              <p class="text-2xs leading-4 text-muted-foreground">{t("plugin.browser.privacy")}</p>
            </div>

            {/* Access mode: hand every tab over, or let every normal tab be used. */}
            <section class="flex flex-col gap-2">
              <h4 class="text-xs font-medium text-foreground">{t("plugin.browser.modeTitle")}</h4>
              <p class="text-2xs leading-4 text-muted-foreground">{t("plugin.browser.modeHint")}</p>
              <div class="flex flex-wrap gap-2" role="group" aria-label={t("plugin.browser.modeTitle")}>
                <For each={["strict", "shared"] as BrowserAccessMode[]}>
                  {(mode) => (
                    <Button
                      type="button"
                      size="xs"
                      variant={current().accessMode === mode ? "default" : "outline"}
                      aria-pressed={current().accessMode === mode}
                      disabled={!!busy()}
                      onClick={() =>
                        current().accessMode === mode
                          ? undefined
                          : void act(`mode-${mode}`, () => setBrowserAccessMode(mode))
                      }
                    >
                      {t(mode === "strict" ? "plugin.browser.modeStrict" : "plugin.browser.modeShared")}
                    </Button>
                  )}
                </For>
              </div>
              <p class="text-2xs leading-4 text-muted-foreground">
                {t(current().accessMode === "shared" ? "plugin.browser.modeSharedHint" : "plugin.browser.modeStrictHint")}
              </p>
            </section>

            {/* Internal distribution: the extension is bundled with the app. */}
            <section class="flex flex-col gap-2">
              <h4 class="text-xs font-medium text-foreground">{t("plugin.browser.installTitle")}</h4>
              <p class="text-2xs leading-4 text-muted-foreground">{t("plugin.browser.installHint")}</p>
              <ol class="list-decimal space-y-1 pl-5 text-2xs leading-4 text-muted-foreground">
                <li>{t("plugin.browser.installStep1")}</li>
                <li>{t("plugin.browser.installStep2")}</li>
                <li>{t("plugin.browser.installStep3")}</li>
              </ol>
              <Show
                when={extensionPath()}
                fallback={
                  <p class="text-2xs leading-4 text-muted-foreground">
                    {inDesktopShell()
                      ? extensionError()
                        ? t("plugin.browser.installFailed", { error: extensionError() })
                        : t("plugin.browser.installLoading")
                      : t("plugin.browser.installUnavailable")}
                  </p>
                }
              >
                <code class="break-all rounded-md border border-border bg-background px-2 py-1 text-2xs">{extensionPath()}</code>
                <div class="flex flex-wrap items-center gap-2">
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
              </Show>
              <Show when={CHROME_EXTENSION_STORE_URL}>
                <a
                  href={CHROME_EXTENSION_STORE_URL}
                  target="_blank"
                  rel="noreferrer"
                  class="text-2xs font-medium text-primary underline underline-offset-2"
                >
                  {t("plugin.browser.installStore")}
                </a>
              </Show>
              <p class="text-2xs leading-4 text-muted-foreground">{t("plugin.browser.installAfterUpdate")}</p>
            </section>

            {/* Pairing */}
            <section class="flex flex-col gap-2">
              <h4 class="text-xs font-medium text-foreground">{t("plugin.browser.pairingTitle")}</h4>
              <p class="text-2xs leading-4 text-muted-foreground">{t("plugin.browser.pairingHint")}</p>
              <Show
                when={current().pairingCode}
                fallback={
                  <div>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={!!busy()}
                      onClick={() => void act("pair", createPairingCode)}
                    >
                      {t("plugin.browser.pairingGenerate")}
                    </Button>
                  </div>
                }
              >
                {(pairing) => (
                  <div class="flex flex-wrap items-center gap-3">
                    <code class="rounded-md border border-border bg-background px-3 py-1.5 font-mono text-base tracking-widest">
                      {pairing().code.slice(0, 4)}-{pairing().code.slice(4)}
                    </code>
                    <span class="text-2xs text-muted-foreground">
                      {t("plugin.browser.pairingSecondsLeft", {
                        seconds: Math.max(0, Math.ceil((pairing().expiresAt - Date.now()) / 1000)),
                      })}
                    </span>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={!!busy()}
                      onClick={() => void act("cancel-pair", cancelPairingCode)}
                    >
                      {t("plugin.browser.pairingCancel")}
                    </Button>
                  </div>
                )}
              </Show>

              <Show when={current().clients.length > 0}>
                <ul class="flex flex-col gap-1.5">
                  <For each={current().clients}>
                    {(client) => (
                      <li class="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-background px-2 py-1.5 text-2xs">
                        <span class="min-w-0 flex-1">
                          <span class="font-medium text-foreground">{t("plugin.browser.clientLabel")}</span>{" "}
                          <span class="text-muted-foreground">
                            {client.extensionVersion ? `v${client.extensionVersion} · ` : ""}
                            {client.connected ? t("plugin.browser.clientOnline") : t("plugin.browser.clientOffline")}
                            {!client.connected && client.lastSeenAt ? ` · ${when(client.lastSeenAt)}` : ""}
                          </span>
                        </span>
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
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
            </section>

            {/* Existing grants */}
            <section class="flex flex-col gap-2">
              <h4 class="text-xs font-medium text-foreground">
                {t("plugin.browser.grantTitle", { n: visibleGrants().length })}
              </h4>
              <Show when={current().accessMode === "shared"}>
                <div class="rounded-md border border-border bg-background px-2 py-1.5 text-2xs leading-4 text-muted-foreground">
                  <div class="font-medium text-foreground">{t("plugin.browser.sharedTitle")}</div>
                  <div class="mt-0.5">
                    {sharedCount() > 0
                      ? t("plugin.browser.sharedSummary", { n: sharedCount() })
                      : t("plugin.browser.sharedEmpty")}
                  </div>
                  <div class="mt-0.5">{t("plugin.browser.sharedStopHint")}</div>
                </div>
              </Show>
              <Show when={visibleGrants().length === 0 && current().accessMode !== "shared"}>
                <p class="text-2xs leading-4 text-muted-foreground">{t("plugin.browser.grantEmpty")}</p>
              </Show>
              <ul class="flex flex-col gap-2">
                <For each={visibleGrants()}>
                  {(grant) => (
                    <li class="flex flex-col gap-1.5 rounded-md border border-border bg-background p-2.5">
                      <div class="flex flex-wrap items-baseline justify-between gap-x-2">
                        <span class="min-w-0 font-medium text-sm break-words">{grant.title || t("plugin.browser.untitled")}</span>
                        <span class={`text-2xs ${grant.status === "active" ? "text-muted-foreground" : "text-amber-600 dark:text-amber-400"}`}>
                          {t(STATUS_KEY[grant.status])}
                          {grant.createdBy === "agent" ? ` · ${t("plugin.browser.createdByAgent")}` : ""}
                        </span>
                      </div>
                      <div class="break-all text-2xs text-muted-foreground">{grant.url}</div>
                      <div class="text-2xs text-muted-foreground">
                        {t("plugin.browser.grantShared")}
                        {" · "}
                        {t("plugin.browser.grantLastUsed", { time: when(grant.lastUsedAt) })}
                      </div>
                      <Show when={grant.reason}>
                        <div class="text-2xs leading-4 text-amber-600 dark:text-amber-400">{grant.reason}</div>
                      </Show>
                      <div class="flex flex-wrap items-center gap-2">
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
            </section>

            {/* Authorize a tab: the tab is the whole permission. */}
            <Show when={current().accessMode === "strict"}>
            <section class="flex flex-col gap-2">
              <h4 class="text-xs font-medium text-foreground">{t("plugin.browser.newGrantTitle")}</h4>
              <Show
                when={freeTabs().length > 0}
                fallback={
                  <p class="text-2xs leading-4 text-muted-foreground">{t("plugin.browser.newGrantNoTabs")}</p>
                }
              >
                <label class="flex flex-col gap-1 text-2xs">
                  <span class="text-muted-foreground">{t("plugin.browser.newGrantTab")}</span>
                  <select
                    class="rounded border border-border bg-background px-1.5 py-1 text-xs"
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
                </label>
                <p class="text-2xs leading-4 text-muted-foreground">{t("plugin.browser.grantShared")}</p>
                <div>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={!!busy()}
                    onClick={() => void act("new-grant", grantPage)}
                  >
                    {busy() === "new-grant" ? t("plugin.browser.newGrantBusy") : t("plugin.browser.newGrantButton")}
                  </Button>
                </div>
              </Show>
            </section>
            </Show>

            <section class="flex flex-col gap-1.5">
              <div>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={!!busy() || current().grants.length === 0}
                  onClick={() => void act("stop-all", stopAllBrowser)}
                >
                  {t("plugin.browser.stopAll")}
                </Button>
              </div>
              <p class="text-2xs leading-4 text-muted-foreground">{t("plugin.browser.stopAllHint")}</p>
            </section>
          </div>
        )}
      </Show>
    </div>
  );
}
