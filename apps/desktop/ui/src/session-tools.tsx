import { createEffect, createMemo, createSignal, on, onCleanup, For, Index, Show } from "solid-js";
import {
  addMcp,
  beginMcpLogin,
  connectMcp,
  disconnectMcp,
  finishMcpLogin,
  readMcp,
  readSkills,
  type LspServer,
  type McpServerStatus,
  type SkillInfo,
} from "./api";
import { t } from "./i18n";
import { explain, fadeSignal } from "./errors";
import { Icon } from "./icons";
import type { MessageKey } from "./locales/zh";
import {
  mcpAddProblem,
  mcpAttention,
  mcpFollowUp,
  mcpRowAction,
  mcpShowAddForm,
  mcpShowLoading,
  type McpAddProblem,
} from "./mcp-panel";
import { Tip } from "./tip";
import { Button } from "@/components/ui/button";
import { RowButton } from "@/components/ui/row-button";
import { MiniTabs } from "@/components/ui/mini-tabs";
import { TextFieldInput } from "@/components/ui/text-field";
import { createRequestOwner } from "./request-owner";

const MCP_STATUS: Record<McpServerStatus["status"], MessageKey> = {
  connected: "mcp.status.connected",
  disabled: "mcp.status.disabled",
  failed: "mcp.status.failed",
  needs_auth: "mcp.status.needs_auth",
  needs_client_registration: "mcp.status.needs_client_registration",
};

const ADD_PROBLEM: Record<McpAddProblem, MessageKey> = {
  name: "mcp.add.name.invalid",
  command: "mcp.add.command.invalid",
  url: "mcp.add.url.invalid",
};

function mcpDot(status: McpServerStatus["status"]): string {
  if (status === "connected") return "bg-status-active";
  if (status === "failed" || status === "needs_client_registration") return "bg-status-error";
  if (status === "needs_auth") return "bg-status-pending";
  return "bg-muted-foreground/40";
}

/**
 * The header's one mark. Sign-in uses the amber of a person who still has to
 * answer — the pending gray sits too close to the muted icon to read there.
 */
export function McpAttentionMark(props: { tone?: "error" | "pending" }) {
  return (
    <Show when={props.tone}>
      {(tone) => (
        <span
          class={`pointer-events-none absolute -right-1 -top-1 size-1.5 rounded-full ${
            tone() === "error" ? "bg-status-error" : "bg-status-cancelled"
          }`}
          aria-hidden="true"
        />
      )}
    </Show>
  );
}

export function useMcpTools(args: {
  sessionId: () => string;
  /** the tools surface only exists on backends that carry MCP (OpenCode) */
  enabled: () => boolean;
  /** the popover and the search popover share an anchor — opening one closes the other */
  onOpen?: () => void;
  onError: (message: string) => void;
}) {
  const [activePanel, setActivePanel] = createSignal<"mcp" | "skills">();
  const mcpOpen = () => activePanel() === "mcp";
  const skillsOpen = () => activePanel() === "skills";
  const [toolsReady, setToolsReady] = createSignal(false);
  const [mcpServers, setMcpServers] = createSignal<[string, McpServerStatus][]>([]);
  /** Undefined while the backend cannot say: old OpenCode without the route. */
  const [skills, setSkills] = createSignal<SkillInfo[] | undefined>();
  /** Kept across session switches until the new session's read resolves so the
   *  header Skills button does not vanish and shift adjacent icons on switch. */
  const [skillsSupported, setSkillsSupported] = createSignal<boolean | undefined>();
  const [mcpBusy, setMcpBusy] = createSignal<string>();
  const [mcpNote, setMcpNote] = fadeSignal<{ name: string; text: string } | undefined>(undefined);
  const [mcpAddOpen, setMcpAddOpen] = createSignal(false);
  const loads = createRequestOwner();
  const actions = createRequestOwner();
  const authRequests = createRequestOwner();
  let lastMcpJson = "";
  let lastSkillsJson = "";

  const loadTools = async (report: boolean): Promise<boolean> => {
    const sessionId = args.sessionId();
    const token = loads.begin(sessionId);
    try {
      // A missing or failing /skill only dims its own section; the server
      // list still lands.
      const [mcp, skillList] = await Promise.all([readMcp(sessionId), readSkills(sessionId).catch(() => undefined)]);
      if (!loads.isCurrent(token)) return false;
      const sortedMcp = Object.entries(mcp ?? {}).sort(([a], [b]) => a.localeCompare(b));
      const mcpJson = JSON.stringify(sortedMcp);
      if (mcpJson !== lastMcpJson) {
        lastMcpJson = mcpJson;
        setMcpServers(sortedMcp);
      }
      const skillsJson = JSON.stringify(skillList ?? null);
      if (skillsJson !== lastSkillsJson) {
        lastSkillsJson = skillsJson;
        setSkills(skillList);
      }
      setSkillsSupported(skillList !== undefined);
      return true;
    } catch (err) {
      if (report && loads.isCurrent(token)) args.onError(explain(err, "error.mcpLoad"));
      return false;
    } finally {
      if (loads.isCurrent(token)) setToolsReady(true);
    }
  };

  createEffect(on(() => args.sessionId(), () => {
    loads.invalidate();
    actions.invalidate();
    authRequests.invalidate();
    mcpAuthWait?.abort();
    mcpAuthWait = undefined;
    lastMcpJson = "";
    lastSkillsJson = "";
    setToolsReady(false);
    setMcpServers([]);
    setSkills(undefined);
    setMcpBusy(undefined);
    setMcpAdding(false);
    setMcpPairs([]);
    setMcpPairsOpen(false);
    setMcpReveal(false);
    setMcpNote(undefined);
    setMcpAddErr("");
    setMcpAuth(undefined);
    setMcpCode("");
  }, { defer: true }));

  const closePanels = () => {
    setActivePanel(undefined);
    setMcpAddOpen(false);
  };

  const toggleMcpPanel = () => {
    if (mcpOpen()) {
      closePanels();
      return;
    }
    args.onOpen?.();
    setMcpNote(undefined);
    if (mcpServers().length === 0) setToolsReady(false);
    setActivePanel("mcp");
    void loadTools(true);
  };

  const toggleSkillsPanel = () => {
    if (skillsOpen()) {
      closePanels();
      return;
    }
    args.onOpen?.();
    setMcpAddOpen(false);
    setActivePanel("skills");
    void loadTools(false);
  };

  createEffect(() => {
    if (args.enabled()) void loadTools(false);
  });

  const toggleMcp = async (name: string, action: "connect" | "disconnect") => {
    const sessionId = args.sessionId();
    const token = actions.begin(sessionId);
    setMcpBusy(name);
    setMcpNote(undefined);
    let follow: ReturnType<typeof mcpFollowUp> = "stay";
    try {
      if (action === "connect") await connectMcp(sessionId, name);
      else await disconnectMcp(sessionId, name);
      if (!actions.isCurrent(token)) return;
      const loaded = await loadTools(false);
      if (!actions.isCurrent(token) || !loaded) return;
      follow = mcpFollowUp(action, mcpServers().find(([n]) => n === name)?.[1].status);
    } catch (err) {
      if (actions.isCurrent(token)) setMcpNote({ name, text: explain(err, "error.mcpUpdate") });
    } finally {
      if (actions.isCurrent(token)) setMcpBusy(undefined);
    }
    if (follow === "auth" && actions.isCurrent(token)) await beginMcpAuth(name);
  };

  const [mcpKind, setMcpKind] = createSignal<"command" | "url">("url");
  const [mcpName, setMcpName] = createSignal("");
  const [mcpValue, setMcpValue] = createSignal("");
  const [mcpPairs, setMcpPairs] = createSignal<{ key: string; value: string }[]>([]);
  const [mcpPairsOpen, setMcpPairsOpen] = createSignal(false);
  const [mcpReveal, setMcpReveal] = createSignal(false);
  const [mcpAdding, setMcpAdding] = createSignal(false);
  const [mcpAddErr, setMcpAddErr] = fadeSignal("");

  // The popover has no refresh control. While it is open, a server can finish
  // connecting after the fetch that opened it, so the same list is read again.
  createEffect(() => {
    if (!args.enabled() || !mcpOpen()) return;
    const timer = setInterval(() => {
      if (mcpBusy() || mcpAdding()) return;
      void loadTools(false);
    }, 5_000);
    onCleanup(() => clearInterval(timer));
  });

  const submitMcp = async (e: Event) => {
    e.preventDefault();
    const name = mcpName().trim();
    const value = mcpValue().trim();
    const kind = mcpKind();
    if (!name || !value || mcpAdding() || mcpAddProblem(kind, name, value)) return;
    const sessionId = args.sessionId();
    const token = actions.begin(sessionId);
    setMcpAdding(true);
    setMcpAddErr("");
    const pairs: Record<string, string> = {};
    for (const row of mcpPairs()) {
      const k = row.key.trim();
      if (k) pairs[k] = row.value;
    }
    const hasPairs = Object.keys(pairs).length > 0;
    try {
      await addMcp(
        sessionId,
        kind === "command"
          ? { name, command: value, ...(hasPairs ? { environment: pairs } : {}) }
          : { name, url: value, ...(hasPairs ? { headers: pairs } : {}) },
      );
      if (!actions.isCurrent(token)) return;
      setMcpName("");
      setMcpValue("");
      setMcpPairs([]);
      setMcpPairsOpen(false);
      setMcpReveal(false);
      setMcpAddOpen(false);
      await loadTools(false);
    } catch (err) {
      if (!actions.isCurrent(token)) return;
      setMcpAddErr(explain(err, "mcp.add.failed"));
    } finally {
      if (actions.isCurrent(token)) setMcpAdding(false);
    }
  };

  const [mcpAuth, setMcpAuth] = createSignal<{ name: string; url: string }>();
  const [mcpCode, setMcpCode] = createSignal("");
  let mcpAuthWait: AbortController | undefined;

  const cancelMcpAuth = () => {
    authRequests.invalidate();
    mcpAuthWait?.abort();
    mcpAuthWait = undefined;
    setMcpBusy(undefined);
    setMcpAuth(undefined);
    setMcpCode("");
  };

  onCleanup(() => {
    loads.invalidate();
    actions.invalidate();
    authRequests.invalidate();
    mcpAuthWait?.abort();
  });

  const beginMcpAuth = async (name: string) => {
    if (mcpBusy()) return;
    cancelMcpAuth();
    const sessionId = args.sessionId();
    const token = authRequests.begin(sessionId);
    const ctl = new AbortController();
    mcpAuthWait = ctl;
    setMcpBusy(name);
    setMcpNote(undefined);
    try {
      const started = await beginMcpLogin(sessionId, name, ctl.signal);
      if (!authRequests.isCurrent(token)) return;
      if ("url" in started && (started.url.startsWith("https://") || started.url.startsWith("http://"))) {
        setMcpAuth({ name, url: started.url });
      } else {
        await loadTools(false);
      }
    } catch (err) {
      if (!authRequests.isCurrent(token) || (err instanceof DOMException && err.name === "AbortError")) return;
      setMcpNote({ name, text: explain(err, "mcp.auth.failed") });
    } finally {
      if (authRequests.isCurrent(token)) setMcpBusy(undefined);
    }
  };

  const finishMcpAuth = async (name: string) => {
    const code = mcpCode().trim();
    if (!code || mcpBusy()) return;
    mcpAuthWait?.abort();
    const sessionId = args.sessionId();
    const token = authRequests.begin(sessionId);
    const ctl = new AbortController();
    mcpAuthWait = ctl;
    setMcpBusy(name);
    setMcpNote(undefined);
    try {
      await finishMcpLogin(sessionId, name, code, ctl.signal);
      if (!authRequests.isCurrent(token)) return;
      setMcpCode("");
      setMcpAuth(undefined);
      await loadTools(false);
    } catch (err) {
      if (!authRequests.isCurrent(token) || (err instanceof DOMException && err.name === "AbortError")) return;
      setMcpNote({ name, text: explain(err, "mcp.auth.failed") });
    } finally {
      if (authRequests.isCurrent(token)) setMcpBusy(undefined);
    }
  };

  return {
    mcpOpen,
    skillsOpen,
    closePanels,
    toggleMcpPanel,
    toggleSkillsPanel,
    attention: () => mcpAttention(mcpServers().map(([, server]) => server.status)),
    mcpServers,
    skills,
    skillsAvailable: () => skillsSupported() === true,
    reloadSkills: () => loadTools(false),
    reloadTools: () => loadTools(false),
    mcpBusy,
    mcpNote,
    mcpAddOpen,
    setMcpAddOpen,
    mcpKind,
    setMcpKind,
    mcpName,
    setMcpName,
    mcpValue,
    setMcpValue,
    mcpPairs,
    setMcpPairs,
    mcpPairsOpen,
    setMcpPairsOpen,
    mcpReveal,
    setMcpReveal,
    mcpAdding,
    mcpAddErr,
    setMcpAddErr,
    mcpAuth,
    mcpCode,
    setMcpCode,
    toolsReady,
    submitMcp,
    toggleMcp,
    beginMcpAuth,
    finishMcpAuth,
    cancelMcpAuth,
  };
}

export function McpPanel(props: {
  tools: ReturnType<typeof useMcpTools>;
  /** the body counts as inside itself, so a dismiss elsewhere leaves it be */
  bindPanel: (el: HTMLDivElement | undefined) => void;
  /** LSP health used to sit in the status bar; it reads here with the servers now */
  lsp?: () => LspServer[] | undefined;
}) {
  const m = () => props.tools;
  const showForm = () => mcpShowAddForm(m().toolsReady(), m().mcpServers().length, m().mcpAddOpen());
  const problem = () => mcpAddProblem(m().mcpKind(), m().mcpName(), m().mcpValue());
  return (
    <div
      ref={props.bindPanel}
      class="surface-popover absolute right-4 top-11 z-30 flex max-h-[min(36rem,calc(100vh-5rem))] w-80 max-w-[calc(100%-2rem)] flex-col overflow-hidden rounded-lg bg-popover"
    >
      <div class="shrink-0 px-3.5 pb-1.5 pt-2.5">
        <h2 class="flex items-center gap-1.5 text-2xs font-medium text-muted-foreground">
          <Icon name="mcp" class="size-4 shrink-0" />
          <span>{t("mcp.title")}</span>
          <Show when={m().mcpServers().length > 0}>
            <span class="ml-auto font-mono text-2xs tabular-nums text-faint-foreground">
              {m().mcpServers().length}
            </span>
          </Show>
        </h2>
      </div>
      <Show when={mcpShowLoading(m().toolsReady(), m().mcpServers().length) || m().mcpServers().length > 0}>
        <div class="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
          <Show when={mcpShowLoading(m().toolsReady(), m().mcpServers().length)}>
            <p class="mt-0.5 px-1.5 text-xs text-muted-foreground">{t("mcp.loading")}</p>
          </Show>
          <Show when={m().mcpServers().length > 0}>
            <ul>
            <For each={m().mcpServers()}>
              {([name, server]) => {
                const busy = () => m().mcpBusy() === name;
                const note = () => (m().mcpNote()?.name === name ? m().mcpNote()?.text : undefined);
                const err = (): string => {
                  if (busy()) return "";
                  if (server.status !== "failed" && server.status !== "needs_client_registration") return "";
                  return server.error ?? "";
                };
                const action = () => mcpRowAction(server.status);
                const auth = () => m().mcpAuth();
                const showAction = () => action() !== undefined && !(action() === "auth" && auth()?.name === name);
                const busyKey = (): MessageKey =>
                  action() === "disconnect" ? "mcp.disconnecting" : action() === "auth" ? "mcp.auth" : "mcp.connecting";
                const actionKey = (): MessageKey =>
                  action() === "disconnect" ? "mcp.disconnect" : action() === "auth" ? "mcp.auth" : "mcp.connect";
                return (
                  <li class="rounded-md px-1.5 py-1.5">
                    <div class="flex items-center gap-2">
                    <span
                      class={`size-1.5 shrink-0 rounded-full ${mcpDot(server.status)}`}
                    />
                    <div class="min-w-0 flex-1">
                      <div class="truncate text-sm">{name}</div>
                      <div
                        class={`flex min-w-0 items-center gap-1 text-2xs ${
                          server.status === "connected"
                            ? "text-status-active"
                            : server.status === "failed" || server.status === "needs_client_registration"
                              ? "text-status-error"
                              : "text-muted-foreground"
                        }`}
                      >
                        <span class="shrink-0">{busy() ? t(busyKey()) : t(MCP_STATUS[server.status])}</span>
                      </div>
                      <Show when={err()}>
                        <details class="mt-1 text-2xs text-muted-foreground">
                          <summary class="cursor-pointer">{t("error.details")}</summary>
                          <p class="select-text break-words">{err()}</p>
                        </details>
                      </Show>
                      <Show when={note()}>
                        <div role="alert" class="break-words text-2xs text-destructive">{note()}</div>
                      </Show>
                    </div>
                    <Show when={showAction()}>
                      <Button
                        type="button"
                        size="xs"
                        variant="icon"
                        disabled={busy()}
                        onClick={() => {
                          if (action() === "auth") void m().beginMcpAuth(name);
                          else if (action() === "disconnect") void m().toggleMcp(name, "disconnect");
                          else void m().toggleMcp(name, "connect");
                        }}
                      >
                        {busy() ? t(busyKey()) : t(actionKey())}
                      </Button>
                    </Show>
                    </div>
                    <Show when={m().mcpAuth()?.name === name ? m().mcpAuth() : undefined}>
                      {(auth) => (
                        <div class="mt-1.5 pl-3.5">
                          <a
                            class="text-xs text-foreground underline"
                            href={auth().url}
                            target="_blank"
                            rel="noreferrer"
                          >
                            {t("mcp.auth.open")}
                          </a>
                          <p class="mt-1 text-2xs text-muted-foreground">{t("mcp.auth.hint")}</p>
                          <form
                            class="mt-1.5 flex gap-1"
                            onSubmit={(e) => {
                              e.preventDefault();
                              void m().finishMcpAuth(name);
                            }}
                          >
                            <TextFieldInput
                              size="xs"
                              class="min-w-0 flex-1"
                              aria-label={t("mcp.auth.code")}
                              placeholder={t("mcp.auth.code")}
                              autocomplete="off"
                              spellcheck={false}
                              value={m().mcpCode()}
                              onInput={(e) => m().setMcpCode(e.currentTarget.value)}
                            />
                            <Button
                              type="submit"
                              size="xs"
                              variant="outline"
                              class="h-7 shrink-0"
                              disabled={busy() || !m().mcpCode().trim()}
                            >
                              {t("mcp.auth.confirm")}
                            </Button>
                          </form>
                          <Button
                            type="button"
                            size="xs"
                            variant="icon"
                            class="mt-1.5"
                            onClick={m().cancelMcpAuth}
                          >
                            {t("mcp.auth.cancel")}
                          </Button>
                        </div>
                      )}
                    </Show>
                  </li>
                );
              }}
            </For>
          </ul>
          </Show>
        </div>
      </Show>
      <Show when={!showForm() && m().mcpServers().length > 0}>
        <div class="flex shrink-0 items-center justify-between gap-2 border-t border-border px-3.5 py-2">
          <Button type="button" size="xs" variant="quiet" class="px-0" onClick={() => m().setMcpAddOpen(true)}>
            {t("mcp.add")}
          </Button>
          <Button
            type="button"
            size="xs"
            variant="quiet"
            class="px-0 text-muted-foreground"
            onClick={() => {
              location.hash = "/settings/mcp";
            }}
          >
            {t("mcp.manageInSettings")}
          </Button>
        </div>
      </Show>
      <Show when={showForm()}>
        <form
          class={`shrink-0 px-3.5 pb-3 pt-2.5 ${m().mcpServers().length > 0 ? "border-t border-border" : ""}`}
          onSubmit={(e) => void m().submitMcp(e)}
        >
          <div class="text-2xs font-medium text-muted-foreground">{t("mcp.add")}</div>
          <TextFieldInput
            size="xs"
            value={m().mcpName()}
            aria-label={t("mcp.add.name")}
            placeholder={t("mcp.add.name")}
            class="mt-1.5"
            onInput={(e) => {
              m().setMcpName(e.currentTarget.value);
              m().setMcpAddErr("");
            }}
          />
          <MiniTabs
            kind="radio"
            label={t("mcp.add")}
            value={m().mcpKind()}
            onChange={(id) => {
              m().setMcpKind(id as "url" | "command");
              m().setMcpPairs([]);
              m().setMcpPairsOpen(false);
              m().setMcpReveal(false);
              m().setMcpAddErr("");
            }}
            options={[
              { id: "url", label: t("mcp.add.url") },
              { id: "command", label: t("mcp.add.command") },
            ]}
            class="mt-1.5 gap-1"
          />
          <TextFieldInput
            size="xs"
            mono
            value={m().mcpValue()}
            aria-label={t(m().mcpKind() === "command" ? "mcp.add.command" : "mcp.add.url")}
            placeholder={t(m().mcpKind() === "command" ? "mcp.add.command.placeholder" : "mcp.add.url.placeholder")}
            class="mt-1.5"
            onInput={(e) => {
              m().setMcpValue(e.currentTarget.value);
              m().setMcpAddErr("");
            }}
          />
          <div class="mt-1.5">
            <div class="flex items-center justify-between gap-1">
              <Button
                type="button"
                size="xs"
                variant="quiet"
                class="h-5 gap-1 px-0 text-2xs"
                onClick={() => {
                  const next = !m().mcpPairsOpen();
                  m().setMcpPairsOpen(next);
                  if (next && m().mcpPairs().length === 0) {
                    m().setMcpPairs([{ key: "", value: "" }]);
                  }
                }}
              >
                <Icon name={m().mcpPairsOpen() ? "chevron" : "chevron-right"} class="size-3" />
                {t(m().mcpKind() === "command" ? "settings.mcp.env" : "settings.mcp.headers")}
                <Show when={m().mcpPairs().filter((r) => r.key.trim()).length > 0}>
                  <span class="font-mono text-faint-foreground">
                    ({m().mcpPairs().filter((r) => r.key.trim()).length})
                  </span>
                </Show>
              </Button>
              <Show when={m().mcpPairsOpen()}>
                <div class="flex items-center gap-1">
                  <Show when={m().mcpPairs().length > 0}>
                    <Button
                      type="button"
                      size="xs"
                      variant="quiet"
                      class="h-5 px-1 text-2xs"
                      onClick={() => m().setMcpReveal((v) => !v)}
                    >
                      {t(m().mcpReveal() ? "settings.mcp.hideValues" : "settings.mcp.showValues")}
                    </Button>
                  </Show>
                  <Button
                    type="button"
                    size="xs"
                    variant="quiet"
                    class="h-5 gap-0.5 px-1 text-2xs"
                    onClick={() => m().setMcpPairs([...m().mcpPairs(), { key: "", value: "" }])}
                  >
                    <Icon name="plus" class="size-2.5" />
                    {t("settings.mcp.addPair")}
                  </Button>
                </div>
              </Show>
            </div>
            <Show when={m().mcpPairsOpen() && m().mcpPairs().length > 0}>
              <div class="-mx-1 -mb-1 mt-0.5 max-h-28 space-y-1 overflow-y-auto px-1 py-1">
                <Index each={m().mcpPairs()}>
                  {(row, idx) => (
                    <div class="flex items-center gap-1">
                      <TextFieldInput
                        size="xs"
                        mono
                        class="w-24 placeholder:text-muted-foreground/60"
                        placeholder={m().mcpKind() === "command" ? "API_KEY" : "Header"}
                        value={row().key}
                        onInput={(e) => {
                          const value = e.currentTarget.value;
                          m().setMcpPairs(
                            m().mcpPairs().map((p, i) => (i === idx ? { ...p, key: value } : p)),
                          );
                        }}
                      />
                      <TextFieldInput
                        size="xs"
                        mono
                        type={m().mcpReveal() ? "text" : "password"}
                        class="min-w-0 flex-1 placeholder:text-muted-foreground/60"
                        placeholder={m().mcpKind() === "command" ? "value" : "Bearer …"}
                        value={row().value}
                        onInput={(e) => {
                          const value = e.currentTarget.value;
                          m().setMcpPairs(
                            m().mcpPairs().map((p, i) => (i === idx ? { ...p, value } : p)),
                          );
                        }}
                      />
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="icon"
                        aria-label={t("settings.mcp.removePair")}
                        onClick={() => {
                          const next = m().mcpPairs().filter((_, i) => i !== idx);
                          m().setMcpPairs(next);
                          if (next.length === 0) m().setMcpPairsOpen(false);
                        }}
                      >
                        <Icon name="x" class="size-3" />
                      </Button>
                    </div>
                  )}
                </Index>
              </div>
            </Show>
          </div>
          <p class="mt-1.5 text-2xs">
            <Show
              when={problem()}
              fallback={<span class="text-muted-foreground">{t("mcp.add.hint")}</span>}
            >
              {(reason) => <span class="text-status-error">{t(ADD_PROBLEM[reason()])}</span>}
            </Show>
          </p>
          <Show when={m().mcpAddErr()}>
            <p class="mt-1 text-2xs text-status-error">{m().mcpAddErr()}</p>
          </Show>
          <div class="mt-1.5 flex items-center gap-1">
            <Button
              type="submit"
              size="xs"
              variant="outline"
              disabled={
                m().mcpAdding() || !m().mcpName().trim() || !m().mcpValue().trim() || problem() !== undefined
              }
            >
              {t(m().mcpAdding() ? "mcp.add.adding" : "mcp.add.submit")}
            </Button>
            <Show when={m().mcpServers().length > 0}>
              <Button type="button" size="xs" variant="quiet" onClick={() => m().setMcpAddOpen(false)}>
                {t("mcp.add.cancel")}
              </Button>
            </Show>
            <Button
              type="button"
              size="xs"
              variant="quiet"
              class="ml-auto px-0 text-muted-foreground"
              onClick={() => {
                location.hash = "/settings/mcp";
              }}
            >
              {t("mcp.manageInSettings")}
            </Button>
          </div>
        </form>
      </Show>
      <Show when={props.lsp?.() !== undefined}>
        <div
          class={`shrink-0 border-t border-border px-3.5 py-2 text-2xs ${
            props.lsp!()!.some((s) => s.status === "error") ? "text-destructive" : "text-muted-foreground"
          }`}
        >
          {props.lsp!()!.some((s) => s.status === "error")
            ? t("status.lspErr", { n: props.lsp!()!.filter((s) => s.status === "error").length })
            : t("status.lsp", { n: props.lsp!()!.length })}
        </div>
      </Show>
    </div>
  );
}

export function SkillsPanel(props: {
  tools: ReturnType<typeof useMcpTools>;
  /** the body counts as inside itself, so a dismiss elsewhere leaves it be */
  bindPanel: (el: HTMLDivElement | undefined) => void;
  /** picking a skill drops `/name ` into the composer; the caller owns the draft */
  onSkill?: (name: string) => void;
}) {
  const [query, setQuery] = createSignal("");
  const all = () => props.tools.skills() ?? [];
  const filtered = createMemo(() => {
    const needle = query().trim().toLocaleLowerCase();
    if (!needle) return all();
    return all().filter((skill) =>
      `${skill.name}\n${skill.description ?? ""}`.toLocaleLowerCase().includes(needle),
    );
  });

  return (
    <div
      ref={props.bindPanel}
      class="surface-popover absolute right-4 top-11 z-30 w-80 max-w-[calc(100%-2rem)] overflow-hidden rounded-lg bg-popover"
    >
      <div class="px-3.5 pb-2 pt-2.5">
        <h2 class="flex items-center gap-1.5 text-2xs font-medium text-muted-foreground">
          <Icon name="scroll-text" class="size-3.5 shrink-0" />
          <span>{t("skill.title")}</span>
          <Show when={all().length > 0}>
            <span class="ml-auto font-mono text-2xs tabular-nums text-faint-foreground">
              {all().length}
            </span>
          </Show>
        </h2>
        <Show when={all().length > 0}>
          <TextFieldInput
            size="xs"
            type="search"
            value={query()}
            onInput={(e) => setQuery(e.currentTarget.value)}
            placeholder={t("skill.search")}
            aria-label={t("skill.search")}
            class="mt-2"
          />
        </Show>
      </div>
      <div class="max-h-72 overflow-y-auto px-2 pb-2.5">
        <Show
          when={all().length > 0}
          fallback={<p class="px-1.5 py-1 text-xs text-muted-foreground">{t("skill.empty")}</p>}
        >
          <Show
            when={filtered().length > 0}
            fallback={<p class="px-1.5 py-1 text-xs text-muted-foreground">{t("skill.noMatches")}</p>}
          >
            <ul>
              <For each={filtered()}>
                {(skill) => (
                  <li>
                    <Tip label={skill.location} class="w-full">
                      <RowButton class="px-1.5" onClick={() => props.onSkill?.(skill.name)}>
                        <div class="min-w-0 flex-1">
                          <div class="truncate text-sm">{skill.name}</div>
                          <Show when={skill.description}>
                            <div class="truncate text-2xs text-muted-foreground">{skill.description}</div>
                          </Show>
                        </div>
                      </RowButton>
                    </Tip>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        </Show>
      </div>
    </div>
  );
}
