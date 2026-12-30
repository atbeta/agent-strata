import { createEffect, createResource, createSignal, For, Index, onCleanup, Show } from "solid-js";
import { Button } from "@/components/ui/button";
import { Collapsible } from "@/components/ui/collapsible";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { EmptyState } from "@/components/ui/empty-state";
import { Switch } from "@/components/ui/switch";
import { TextFieldInput } from "@/components/ui/text-field";
import { folderLabel, revealPath, type McpServerStatus } from "./api";
import { connectionName } from "./connection-name";
import { explain, fadeSignal } from "./errors";
import { t, type MessageKey } from "./i18n";
import { Icon } from "./icons";
import {
  deleteManagedMcp,
  finishManagedMcpAuth,
  inspectManagedMcp,
  readManagedMcp,
  saveManagedMcp,
  startManagedMcpAuth,
  toggleManagedMcp,
  type ManagedMcpConfig,
  type ManagedMcpItem,
  type McpInventory,
} from "./mcp-manage-api";
import { mcpRowAction } from "./mcp-panel";
import { settled } from "./resource";
import { Card, Group, pickerTrigger, Segmented } from "./settings-blocks";
import { inDesktopShell } from "./shell";
import { Tip } from "./tip";
import { useRefreshFeedback } from "./use-refresh";
import type { ConnectionsCtl } from "./use-connections";
import { cn } from "@/lib/utils";

interface KvRow {
  key: string;
  value: string;
}

interface DraftState {
  editing: boolean;
  name: string;
  scope: "global" | "project";
  type: "local" | "remote";
  command: string;
  url: string;
  pairs: KvRow[];
  enabled: boolean;
  timeout?: number;
}

const MCP_STATUS: Record<McpServerStatus["status"], MessageKey> = {
  connected: "mcp.status.connected",
  disabled: "mcp.status.disabled",
  failed: "mcp.status.failed",
  needs_auth: "mcp.status.needs_auth",
  needs_client_registration: "mcp.status.needs_client_registration",
};

function statusDot(status: McpServerStatus["status"] | undefined, enabled?: boolean): string {
  if (status === "connected") return "bg-status-active";
  if (status === "failed" || status === "needs_client_registration") return "bg-status-error";
  if (status === "needs_auth") return "bg-status-pending";
  if (enabled === false || status === "disabled") return "bg-muted-foreground/40";
  return "bg-muted-foreground/40";
}

function transportTag(cfg: ManagedMcpConfig): "stdio" | "sse" | "http" {
  if (cfg.type === "local") return "stdio";
  if (cfg.url) {
    try {
      if (new URL(cfg.url).pathname.replace(/\/+$/, "").toLowerCase().endsWith("/sse")) {
        return "sse";
      }
    } catch {
      // fall back to http
    }
  }
  return "http";
}

function visibleStatus(item: ManagedMcpItem): { text: string; tone: string } | undefined {
  const st = item.status?.status;
  if (!st || st === "connected") return undefined;
  if (st === "needs_auth") return { text: t(MCP_STATUS[st]), tone: "text-status-pending" };
  if (st === "failed" || st === "needs_client_registration") {
    return { text: t(MCP_STATUS[st]), tone: "text-status-error" };
  }
  if (st === "disabled" && !item.writable) {
    return { text: t(MCP_STATUS[st]), tone: "text-muted-foreground" };
  }
  return undefined;
}

function formatCommand(parts?: string[]): string {
  if (!parts || parts.length === 0) return "";
  return parts.map((p) => (/\s/.test(p) ? `"${p.replace(/"/g, '\\"')}"` : p)).join(" ");
}

function pairsToMap(rows: KvRow[]): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const row of rows) {
    const k = row.key.trim();
    if (!k) continue;
    out[k] = row.value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function mapToPairs(map?: Record<string, string>): KvRow[] {
  if (!map) return [];
  return Object.entries(map).map(([key, value]) => ({ key, value }));
}

const fieldLabel = "block text-2xs text-muted-foreground mb-1";

export function McpSettings(props: { conns: ConnectionsCtl }) {
  const opencodeConns = () =>
    (settled(props.conns.conns)?.connections ?? []).filter((c) => c.backend === "opencode");

  const [selectedConnId, setSelectedConnId] = createSignal("");
  const [selectedWorkspace, setSelectedWorkspace] = createSignal("");
  const [draft, setDraft] = createSignal<DraftState>();
  const [revealSecrets, setRevealSecrets] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  const [busyName, setBusyName] = createSignal("");
  const [pendingDelete, setPendingDelete] = createSignal<ManagedMcpItem>();
  const [auth, setAuth] = createSignal<{ name: string; url?: string }>();
  const [authCode, setAuthCode] = createSignal("");
  const [note, setNote] = fadeSignal("");
  const [err, setErr] = fadeSignal("");
  const [probedInventory, setProbedInventory] = createSignal<Record<string, McpInventory>>({});
  const [expandedName, setExpandedName] = createSignal("");
  const [expandedTool, setExpandedTool] = createSignal("");
  const [toolFilter, setToolFilter] = createSignal("");
  let inspectToken = 0;
  let lastInspectedKey = "";
  let settleTimers: ReturnType<typeof setTimeout>[] = [];

  const clearSettleTimers = () => {
    for (const id of settleTimers) clearTimeout(id);
    settleTimers = [];
  };
  onCleanup(clearSettleTimers);

  const notifyChanged = (followUp: boolean) => {
    window.dispatchEvent(new Event("strata-mcp-changed"));
    clearSettleTimers();
    if (!followUp) return;
    settleTimers = [
      setTimeout(() => void refetch(), 1_000),
      setTimeout(() => void refetch(), 2_500),
    ];
  };

  const applySyncNote = (res: { reloaded: boolean; deferred?: boolean }, okMessage: string) => {
    if (res.deferred) setNote(t("settings.mcp.deferred"));
    else if (!res.reloaded) setNote(t("settings.mcp.reloadUnconfirmed"));
    else if (okMessage) setNote(okMessage);
  };

  createEffect(() => {
    const list = opencodeConns();
    if (list.length === 0) {
      setSelectedConnId("");
      return;
    }
    if (!list.some((c) => c.id === selectedConnId())) {
      setSelectedConnId(list[0]!.id);
      setSelectedWorkspace("");
      setAuth(undefined);
      setAuthCode("");
    }
  });

  const [listing, { refetch }] = createResource(
    () => {
      const conn = selectedConnId();
      if (!conn) return undefined;
      return { conn, workspace: selectedWorkspace() || undefined };
    },
    async ({ conn, workspace }) => readManagedMcp(conn, workspace),
  );

  const data = () => settled(listing);
  const currentConn = () => opencodeConns().find((c) => c.id === selectedConnId());

  const runInspect = async (force = false) => {
    const conn = selectedConnId();
    if (!conn) return;
    const workspace = selectedWorkspace() || undefined;
    const token = ++inspectToken;
    try {
      const res = await inspectManagedMcp({ connection: conn, workspace, force });
      if (token !== inspectToken) return;
      if (force) setProbedInventory(res.inventory);
      else setProbedInventory((cur) => ({ ...cur, ...res.inventory }));
    } catch {
      // Progressive enhancement only: probing failures never block MCP management.
    }
  };

  createEffect(() => {
    const snap = data();
    const conn = selectedConnId();
    const ws = selectedWorkspace();
    if (!snap || !conn) return;
    const key = `${conn}|${ws}|${snap.servers.map((s) => `${s.name}:${s.status?.status ?? ""}`).join(",")}`;
    if (key === lastInspectedKey) return;
    const needsProbe = snap.servers.some(
      (s) =>
        s.config !== undefined &&
        s.config.enabled !== false &&
        s.status?.status !== "disabled" &&
        s.status?.status !== "needs_auth" &&
        !s.inventory &&
        !probedInventory()[s.name],
    );
    if (!needsProbe) return;
    lastInspectedKey = key;
    void runInspect(false);
  });

  const inventoryOf = (item: ManagedMcpItem): McpInventory | undefined =>
    probedInventory()[item.name] ?? item.inventory;

  const inventoryLabel = (inv: McpInventory): string =>
    inv.resources > 0
      ? t("settings.mcp.toolsAndResources", { tools: inv.tools.length, resources: inv.resources })
      : t("settings.mcp.toolsCount", { tools: inv.tools.length });

  const refreshFeedback = useRefreshFeedback();
  const refreshBusy = () => listing.loading || refreshFeedback.refreshing();
  const refreshLabel = () =>
    refreshFeedback.refreshing()
      ? t("common.refreshing")
      : refreshFeedback.refreshed()
        ? t("common.refreshed")
        : t("settings.mcp.refresh");

  const refreshAll = () =>
    refreshFeedback.run(async () => {
      lastInspectedKey = "";
      await refetch();
      await runInspect(true);
      return !listing.error;
    });
  const canCreate = () => {
    const d = data();
    if (!d || !d.connection.local) return false;
    return d.globalAvailable || Boolean(d.workspace);
  };

  const openCreate = () => {
    const d = data();
    const scope: "global" | "project" = d?.globalAvailable ? "global" : "project";
    setRevealSecrets(false);
    setErr("");
    setDraft({
      editing: false,
      name: "",
      scope,
      type: "local",
      command: "",
      url: "",
      pairs: [],
      enabled: true,
    });
  };

  const openEdit = (item: ManagedMcpItem) => {
    if (!item.writable || !item.config || item.scope === "runtime") return;
    setRevealSecrets(false);
    setErr("");
    setDraft({
      editing: true,
      name: item.name,
      scope: item.scope,
      type: item.config.type,
      command: formatCommand(item.config.command),
      url: item.config.url ?? "",
      pairs: mapToPairs(item.config.type === "local" ? item.config.environment : item.config.headers),
      enabled: item.config.enabled,
      timeout: item.config.timeout,
    });
  };

  const updateDraft = (patch: Partial<DraftState>) => {
    setDraft((cur) => (cur ? { ...cur, ...patch } : cur));
  };

  const saveDraft = async () => {
    const cur = draft();
    const conn = selectedConnId();
    if (!cur || !conn) return;
    const name = cur.name.trim();
    if (!name) {
      setErr(t("mcp.add.name.invalid"));
      return;
    }
    setSaving(true);
    setErr("");
    setNote("");
    try {
      const pairs = pairsToMap(cur.pairs);
      const res = await saveManagedMcp(name, {
        connection: conn,
        workspace: selectedWorkspace() || undefined,
        scope: cur.scope,
        config:
          cur.type === "local"
            ? {
                type: "local",
                command: cur.command.trim(),
                ...(pairs ? { environment: pairs } : {}),
                enabled: cur.enabled,
                ...(cur.timeout !== undefined ? { timeout: cur.timeout } : {}),
              }
            : {
                type: "remote",
                url: cur.url.trim(),
                ...(pairs ? { headers: pairs } : {}),
                enabled: cur.enabled,
                ...(cur.timeout !== undefined ? { timeout: cur.timeout } : {}),
              },
      });
      setDraft(undefined);
      applySyncNote(res, t("settings.mcp.saved", { name }));
      await refetch();
      notifyChanged(cur.enabled && res.reloaded);
    } catch (e) {
      setErr(explain(e, "error.action"));
    } finally {
      setSaving(false);
    }
  };

  const toggleEnabled = async (item: ManagedMcpItem, next: boolean) => {
    if (!item.writable || !item.config || item.scope === "runtime") return;
    const conn = selectedConnId();
    if (!conn) return;
    setBusyName(item.name);
    setErr("");
    try {
      const res = await saveManagedMcp(item.name, {
        connection: conn,
        workspace: selectedWorkspace() || undefined,
        scope: item.scope,
        config: { ...item.config, enabled: next },
      });
      if (!next) {
        if (expandedName() === item.name) setExpandedName("");
        setProbedInventory((cur) => {
          if (!(item.name in cur)) return cur;
          const copy = { ...cur };
          delete copy[item.name];
          return copy;
        });
      }
      applySyncNote(
        res,
        t(next ? "settings.mcp.enabledNote" : "settings.mcp.disabledNote", { name: item.name }),
      );
      await refetch();
      notifyChanged(next && res.reloaded);
      if (next && item.config.type === "remote") {
        void runInspect(false);
      }
    } catch (e) {
      setErr(explain(e, "error.action"));
    } finally {
      setBusyName("");
    }
  };

  const confirmDelete = async () => {
    const item = pendingDelete();
    const conn = selectedConnId();
    if (!item || !conn || item.scope === "runtime") return;
    setBusyName(item.name);
    setErr("");
    try {
      const res = await deleteManagedMcp(item.name, {
        connection: conn,
        scope: item.scope,
        workspace: selectedWorkspace() || undefined,
      });
      setPendingDelete(undefined);
      if (draft()?.editing && draft()?.name === item.name) setDraft(undefined);
      applySyncNote(res, t("settings.mcp.deleted", { name: item.name }));
      await refetch();
      notifyChanged(false);
    } catch (e) {
      setErr(explain(e, "error.action"));
      setPendingDelete(undefined);
    } finally {
      setBusyName("");
    }
  };

  const runRuntimeAction = async (item: ManagedMcpItem, action: "connect" | "disconnect" | "auth") => {
    const conn = selectedConnId();
    if (!conn) return;
    setBusyName(item.name);
    setErr("");
    try {
      if (action === "auth") {
        const res = await startManagedMcpAuth(item.name, {
          connection: conn,
          workspace: selectedWorkspace() || undefined,
        });
        if ("url" in res) {
          setAuth({ name: item.name, url: res.url });
          setAuthCode("");
        } else {
          await refetch();
          notifyChanged(false);
        }
      } else {
        await toggleManagedMcp(item.name, action, {
          connection: conn,
          workspace: selectedWorkspace() || undefined,
        });
        await refetch();
        notifyChanged(action === "connect");
      }
    } catch (e) {
      setErr(explain(e, "error.action"));
    } finally {
      setBusyName("");
    }
  };

  const submitAuth = async () => {
    const target = auth();
    const conn = selectedConnId();
    const code = authCode().trim();
    if (!target || !conn || !code) return;
    setBusyName(target.name);
    setErr("");
    try {
      await finishManagedMcpAuth(target.name, {
        connection: conn,
        workspace: selectedWorkspace() || undefined,
        code,
      });
      setAuth(undefined);
      setAuthCode("");
      await refetch();
      notifyChanged(true);
    } catch (e) {
      setErr(explain(e, "error.action"));
    } finally {
      setBusyName("");
    }
  };

  const scopeBadge = (scope: ManagedMcpItem["scope"]) => {
    if (scope === "global") return t("skills.scope.global");
    if (scope === "project") return t("skills.scope.project");
    return t("settings.mcp.scope.runtime");
  };

  return (
    <Show
      when={opencodeConns().length > 0}
      fallback={
        <Group hint={t("settings.mcp.hint")}>
          <EmptyState
            icon="mcp"
            layout="inline"
            title={t("settings.mcp.noConnection")}
            description={t("settings.mcp.noConnectionHint", {
              section: t("settings.section.backends"),
            })}
          />
        </Group>
      }
    >
      <Group hint={t("settings.mcp.hint")}>
        <div class="mb-3 flex flex-wrap items-center gap-2">
          <Show when={opencodeConns().length > 1}>
            <DropdownMenu>
              <DropdownMenuTrigger class={`${pickerTrigger} w-auto max-w-56`} aria-label={t("settings.section.backends")}>
                <span class="truncate">{currentConn() ? connectionName(currentConn()!) : "—"}</span>
                <Icon name="chevron" class="size-3 shrink-0 text-muted-foreground" />
              </DropdownMenuTrigger>
              <DropdownMenuContent class="max-h-80 w-[var(--kb-popper-anchor-width)] min-w-0 overflow-y-auto">
                <For each={opencodeConns()}>
                  {(conn) => (
                    <DropdownMenuItem
                      onSelect={() => {
                        setSelectedConnId(conn.id);
                        setSelectedWorkspace("");
                        setDraft(undefined);
                        setAuth(undefined);
                        setAuthCode("");
                      }}
                    >
                      <span class="min-w-0 flex-1 truncate">{connectionName(conn)}</span>
                      <Show when={currentConn()?.id === conn.id}>
                        <Icon name="check" class="size-3" />
                      </Show>
                    </DropdownMenuItem>
                  )}
                </For>
              </DropdownMenuContent>
            </DropdownMenu>
          </Show>

          <Show when={(data()?.workspaces.length ?? 0) > 0}>
            <DropdownMenu>
              <DropdownMenuTrigger class={`${pickerTrigger} w-auto max-w-64`} aria-label={t("settings.mcp.workspace")}>
                <Icon name="folder" class="size-3.5 shrink-0 text-faint-foreground" />
                <span class="truncate">
                  {selectedWorkspace() ? folderLabel(selectedWorkspace()) : t("settings.mcp.allGlobal")}
                </span>
                <Icon name="chevron" class="size-3 shrink-0 text-muted-foreground" />
              </DropdownMenuTrigger>
              <DropdownMenuContent class="max-h-80 w-[var(--kb-popper-anchor-width)] min-w-0 overflow-y-auto">
                <DropdownMenuItem onSelect={() => setSelectedWorkspace("")}>
                  <span class="min-w-0 flex-1 truncate">{t("settings.mcp.allGlobal")}</span>
                  <Show when={!selectedWorkspace()}>
                    <Icon name="check" class="size-3" />
                  </Show>
                </DropdownMenuItem>
                <For each={data()?.workspaces ?? []}>
                  {(ws) => (
                    <DropdownMenuItem onSelect={() => setSelectedWorkspace(ws.directory)}>
                      <span class="min-w-0 flex-1 truncate">{ws.name || folderLabel(ws.directory)}</span>
                      <Show when={selectedWorkspace() === ws.directory}>
                        <Icon name="check" class="size-3" />
                      </Show>
                    </DropdownMenuItem>
                  )}
                </For>
              </DropdownMenuContent>
            </DropdownMenu>
          </Show>

          <div class="ml-auto flex items-center gap-1.5">
            <Tip label={refreshLabel()}>
              <Button
                type="button"
                size="icon-sm"
                variant="icon"
                aria-label={refreshLabel()}
                aria-busy={refreshBusy()}
                disabled={refreshBusy()}
                onClick={() => void refreshAll()}
              >
                <Show
                  when={refreshFeedback.refreshed()}
                  fallback={
                    <Icon
                      name="refresh"
                      class={cn("size-3.5", refreshBusy() && "motion-safe:animate-spin")}
                    />
                  }
                >
                  <Icon name="check" class="size-3.5 text-status-active" />
                </Show>
              </Button>
            </Tip>
            <Show when={canCreate()}>
              <Button
                type="button"
                size="sm"
                variant="outline"
                class="gap-1.5"
                onClick={() => (draft() ? setDraft(undefined) : openCreate())}
              >
                <Icon name={draft() ? "x" : "plus"} class="size-3.5" />
                {draft() ? t("confirm.cancel") : t("settings.mcp.add")}
              </Button>
            </Show>
          </div>
        </div>

        <Show when={data() && !data()!.connection.local}>
          <p class="mb-2 flex items-start gap-1.5 text-2xs leading-4 text-muted-foreground">
            <Icon name="alert" class="mt-0.5 size-3 shrink-0" />
            <span>{t("settings.mcp.remoteReadonly")}</span>
          </p>
        </Show>

        <Show when={err() || note()}>
          <p
            role={err() ? "alert" : "status"}
            class={`mb-2 flex items-center gap-1.5 text-2xs ${
              err() ? "text-destructive" : "text-muted-foreground"
            }`}
          >
            <Icon name={err() ? "alert" : "check"} class="size-3 shrink-0" />
            {err() || note()}
          </p>
        </Show>

        <Show when={draft()}>
          {(cur) => (
            <Card class="mb-3">
              <div class="space-y-3 py-3">
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <Segmented
                    label={t("settings.mcp.type")}
                    value={cur().type}
                    onChange={(next) =>
                      updateDraft({ type: next as "local" | "remote", pairs: [] })
                    }
                    options={[
                      { id: "local", label: t("mcp.add.command") },
                      { id: "remote", label: t("mcp.add.url") },
                    ]}
                  />
                  <Show when={!cur().editing && data()?.globalAvailable && Boolean(data()?.workspace)}>
                    <Segmented
                      label={t("settings.mcp.scope")}
                      value={cur().scope}
                      onChange={(next) => updateDraft({ scope: next as "global" | "project" })}
                      options={[
                        { id: "global", label: t("skills.scope.global") },
                        { id: "project", label: t("skills.scope.project") },
                      ]}
                    />
                  </Show>
                </div>

                <div>
                  <label class={fieldLabel} for="mcp-name">
                    {t("mcp.add.name")}
                  </label>
                  <TextFieldInput
                    id="mcp-name"
                    size="sm"
                    mono
                    disabled={cur().editing}
                    value={cur().name}
                    placeholder="github"
                    onInput={(e) => updateDraft({ name: e.currentTarget.value })}
                    class="bg-background text-xs placeholder:text-xs placeholder:text-muted-foreground/60"
                  />
                </div>

                <Show
                  when={cur().type === "local"}
                  fallback={
                    <div>
                      <label class={fieldLabel} for="mcp-url">
                        {t("mcp.add.url")}
                      </label>
                      <TextFieldInput
                        id="mcp-url"
                        size="sm"
                        mono
                        value={cur().url}
                        placeholder="https://example.com/mcp"
                        onInput={(e) => updateDraft({ url: e.currentTarget.value })}
                        class="bg-background text-xs placeholder:text-xs placeholder:text-muted-foreground/60"
                      />
                    </div>
                  }
                >
                  <div>
                    <label class={fieldLabel} for="mcp-command">
                      {t("mcp.add.command")}
                    </label>
                    <TextFieldInput
                      id="mcp-command"
                      size="sm"
                      mono
                      value={cur().command}
                      placeholder="npx -y @modelcontextprotocol/server-filesystem /path"
                      onInput={(e) => updateDraft({ command: e.currentTarget.value })}
                      class="bg-background text-xs placeholder:text-xs placeholder:text-muted-foreground/60"
                    />
                  </div>
                </Show>

                <div>
                  <div class="mb-1.5 flex items-center justify-between gap-2">
                    <span class="text-2xs text-muted-foreground">
                      {cur().type === "local" ? t("settings.mcp.env") : t("settings.mcp.headers")}
                    </span>
                    <div class="flex items-center gap-1.5">
                      <Show when={cur().pairs.length > 0}>
                        <Button
                          type="button"
                          size="sm"
                          variant="quiet"
                          class="h-7 px-2 text-xs"
                          onClick={() => setRevealSecrets((v) => !v)}
                        >
                          {revealSecrets() ? t("settings.mcp.hideValues") : t("settings.mcp.showValues")}
                        </Button>
                      </Show>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        class="h-7 gap-1 px-2.5 text-xs"
                        onClick={() => updateDraft({ pairs: [...cur().pairs, { key: "", value: "" }] })}
                      >
                        <Icon name="plus" class="size-3" />
                        {t("settings.mcp.addPair")}
                      </Button>
                    </div>
                  </div>
                  <Show when={cur().pairs.length > 0}>
                    <div class="space-y-1.5">
                      <Index each={cur().pairs}>
                        {(row, idx) => (
                          <div class="flex items-center gap-2">
                            <TextFieldInput
                              size="sm"
                              mono
                              class="w-40 bg-background text-xs placeholder:text-xs placeholder:text-muted-foreground/60"
                              placeholder={cur().type === "local" ? "API_KEY" : "Authorization"}
                              value={row().key}
                              onInput={(e) => {
                                const value = e.currentTarget.value;
                                updateDraft({
                                  pairs: cur().pairs.map((p, i) => (i === idx ? { ...p, key: value } : p)),
                                });
                              }}
                            />
                            <TextFieldInput
                              size="sm"
                              mono
                              type={revealSecrets() ? "text" : "password"}
                              class="min-w-0 flex-1 bg-background text-xs placeholder:text-xs placeholder:text-muted-foreground/60"
                              placeholder={cur().type === "local" ? "{env:API_KEY}" : "Bearer …"}
                              value={row().value}
                              onInput={(e) => {
                                const value = e.currentTarget.value;
                                updateDraft({
                                  pairs: cur().pairs.map((p, i) => (i === idx ? { ...p, value } : p)),
                                });
                              }}
                            />
                            <Button
                              type="button"
                              size="icon-sm"
                              variant="icon"
                              aria-label={t("settings.mcp.removePair")}
                              onClick={() =>
                                updateDraft({
                                  pairs: cur().pairs.filter((_, i) => i !== idx),
                                })
                              }
                            >
                              <Icon name="x" class="size-3.5" />
                            </Button>
                          </div>
                        )}
                      </Index>
                    </div>
                  </Show>
                </div>

                <div class="flex items-center justify-between pt-1">
                  <label class="flex items-center gap-2 text-xs text-muted-foreground">
                    <Switch
                      checked={cur().enabled}
                      aria-label={t("settings.mcp.enabled")}
                      onChange={(enabled) => updateDraft({ enabled })}
                    />
                    {t("settings.mcp.enabled")}
                  </label>
                  <div class="flex items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={saving()}
                      onClick={() => setDraft(undefined)}
                    >
                      {t("confirm.cancel")}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      disabled={
                        saving() ||
                        !cur().name.trim() ||
                        !(cur().type === "local" ? cur().command.trim() : cur().url.trim())
                      }
                      aria-busy={saving()}
                      onClick={() => void saveDraft()}
                    >
                      {saving() ? t("settings.mcp.saving") : t("settings.mcp.save")}
                    </Button>
                  </div>
                </div>
              </div>
            </Card>
          )}
        </Show>

        <Card class="px-0">
          <Show
            when={data()}
            fallback={
              <p class="px-4 py-3 text-sm text-muted-foreground">
                {listing.error ? explain(listing.error, "error.action") : t("settings.mcp.loading")}
              </p>
            }
          >
            {(snap) => (
              <Show
                when={snap().servers.length > 0}
                fallback={
                  <p class="px-4 py-3 text-sm text-muted-foreground">{t("settings.mcp.empty")}</p>
                }
              >
                <For each={snap().servers}>
                  {(item) => {
                    const busy = () => busyName() === item.name;
                    const runtimeAct = () => (item.status ? mcpRowAction(item.status.status) : undefined);
                    const inlineAct = () => {
                      const act = runtimeAct();
                      if (!act) return undefined;
                      if (act === "auth") return act;
                      if (!item.writable) return act;
                      if (item.config?.enabled && act === "connect") return act;
                      return undefined;
                    };
                    const statusBadge = () => visibleStatus(item);
                    const detailText = () =>
                      item.config?.type === "local"
                        ? formatCommand(item.config.command)
                        : item.config?.url ?? "";
                    const inv = () => inventoryOf(item);
                    const isExpanded = () => expandedName() === item.name;
                    const filteredTools = () => {
                      const list = inv()?.tools ?? [];
                      const q = toolFilter().trim().toLocaleLowerCase();
                      if (!q) return list;
                      return list.filter((tool) =>
                        `${tool.name}\n${tool.description ?? ""}`.toLocaleLowerCase().includes(q),
                      );
                    };
                    return (
                      <div class="px-4 py-3">
                        <div class="flex flex-col gap-2.5 @min-[560px]/main:flex-row @min-[560px]/main:items-center @min-[560px]/main:gap-3">
                          <div class="min-w-0 flex-1">
                            <div class="flex flex-wrap items-center gap-2">
                              <span
                                title={item.status ? t(MCP_STATUS[item.status.status]) : undefined}
                                class={`size-1.5 shrink-0 rounded-full ${statusDot(item.status?.status, item.config?.enabled)}`}
                              />
                              <span class="truncate text-sm font-medium text-foreground">{item.name}</span>
                              <Show when={item.config}>
                                {(cfg) => (
                                  <span class="rounded bg-secondary/60 px-1.5 py-0.5 font-mono text-[10px] leading-none text-muted-foreground">
                                    {transportTag(cfg())}
                                  </span>
                                )}
                              </Show>
                              <Show when={statusBadge()}>
                                {(st) => <span class={`text-2xs ${st().tone}`}>{st().text}</span>}
                              </Show>
                            </div>
                            <p class="mt-0.5 flex items-center gap-1.5 text-2xs text-muted-foreground">
                              <span class="shrink-0 text-muted-foreground/80">{scopeBadge(item.scope)}</span>
                              <Show when={detailText()}>
                                <span aria-hidden="true" class="text-muted-foreground/40">·</span>
                                <span class="min-w-0 truncate font-mono" title={detailText()}>
                                  {detailText()}
                                </span>
                              </Show>
                            </p>
                            <Show when={item.status?.error}>
                              <p class="mt-1 break-words text-2xs text-destructive">
                                {item.status!.error}
                              </p>
                            </Show>
                          </div>

                          <div class="flex shrink-0 flex-wrap items-center gap-2">
                            <Show when={inv()}>
                              {(info) => (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="quiet"
                                  class="gap-1 px-2 text-xs tabular-nums text-muted-foreground"
                                  aria-expanded={isExpanded()}
                                  onClick={() => {
                                    if (isExpanded()) {
                                      setExpandedName("");
                                      setExpandedTool("");
                                    } else {
                                      setToolFilter("");
                                      setExpandedTool("");
                                      setExpandedName(item.name);
                                    }
                                  }}
                                >
                                  <span>{inventoryLabel(info())}</span>
                                  <Icon
                                    name="chevron"
                                    class={`size-3 shrink-0 transition-transform ${isExpanded() ? "" : "-rotate-90"}`}
                                  />
                                </Button>
                              )}
                            </Show>
                            <Show when={inlineAct()}>
                              {(act) => (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  disabled={busy()}
                                  onClick={() => void runRuntimeAction(item, act())}
                                >
                                  {act() === "auth"
                                    ? t("mcp.auth")
                                    : act() === "disconnect"
                                      ? t("mcp.disconnect")
                                      : item.writable
                                        ? t("settings.mcp.reconnect")
                                        : t("mcp.connect")}
                                </Button>
                              )}
                            </Show>
                            <Show when={item.writable && item.config}>
                              <Switch
                                checked={item.config!.enabled}
                                disabled={busy()}
                                aria-label={item.name}
                                onChange={(next) => void toggleEnabled(item, next)}
                              />
                              <div class="flex items-center gap-0.5">
                                <Tip label={t("settings.mcp.edit")}>
                                  <Button
                                    type="button"
                                    size="icon-sm"
                                    variant="icon"
                                    disabled={busy()}
                                    aria-label={t("settings.mcp.edit")}
                                    onClick={() => openEdit(item)}
                                  >
                                    <Icon name="pencil" class="size-3.5" />
                                  </Button>
                                </Tip>
                                <Show when={inDesktopShell() && item.file}>
                                  <Tip label={t("settings.data.reveal")}>
                                    <Button
                                      type="button"
                                      size="icon-sm"
                                      variant="icon"
                                      aria-label={t("settings.data.reveal")}
                                      onClick={() => void revealPath(item.file!).catch(() => {})}
                                    >
                                      <Icon name="folder" class="size-3.5" />
                                    </Button>
                                  </Tip>
                                </Show>
                                <Tip label={t("settings.mcp.delete")}>
                                  <Button
                                    type="button"
                                    size="icon-sm"
                                    variant="icon"
                                    class="hover:bg-destructive/10 hover:text-destructive"
                                    disabled={busy()}
                                    aria-label={t("settings.mcp.delete")}
                                    onClick={() => setPendingDelete(item)}
                                  >
                                    <Icon name="trash" class="size-3.5" />
                                  </Button>
                                </Tip>
                              </div>
                            </Show>
                          </div>
                        </div>

                        <Collapsible open={isExpanded() && Boolean(inv())}>
                          <Show when={inv()}>
                            {(info) => (
                              <div class="mt-2.5 border-t border-border/50 pt-2.5">
                              <Show when={info().tools.length > 8}>
                                <TextFieldInput
                                  size="xs"
                                  type="search"
                                  class="mb-2 bg-background text-xs placeholder:text-muted-foreground/60"
                                  placeholder={t("settings.mcp.toolsSearch")}
                                  aria-label={t("settings.mcp.toolsSearch")}
                                  value={toolFilter()}
                                  onInput={(e) => setToolFilter(e.currentTarget.value)}
                                />
                              </Show>
                              <Show
                                when={info().tools.length > 0}
                                fallback={
                                  <p class="text-2xs text-muted-foreground">{t("settings.mcp.toolsEmpty")}</p>
                                }
                              >
                                <Show
                                  when={filteredTools().length > 0}
                                  fallback={
                                    <p class="text-2xs text-muted-foreground">{t("settings.mcp.toolsNoMatch")}</p>
                                  }
                                >
                                  <ul class="max-h-64 space-y-1.5 overflow-y-auto pr-1">
                                    <For each={filteredTools()}>
                                      {(tool) => {
                                        const toolKey = `${item.name}:${tool.name}`;
                                        const toolOpen = () => expandedTool() === toolKey;
                                        return (
                                          <li
                                            class={`rounded-sm bg-secondary/25 px-2.5 py-1.5 transition-colors ${
                                              tool.description ? "cursor-pointer hover:bg-secondary/45" : ""
                                            }`}
                                            onClick={() => {
                                              if (!tool.description) return;
                                              setExpandedTool(toolOpen() ? "" : toolKey);
                                            }}
                                          >
                                            <div class="font-mono text-xs text-foreground">{tool.name}</div>
                                            <Show when={tool.description}>
                                              <p
                                                class={`mt-0.5 text-2xs text-muted-foreground ${
                                                  toolOpen() ? "whitespace-pre-wrap break-words" : "line-clamp-2"
                                                }`}
                                              >
                                                {tool.description}
                                              </p>
                                            </Show>
                                          </li>
                                        );
                                      }}
                                    </For>
                                  </ul>
                                </Show>
                              </Show>
                              </div>
                            )}
                          </Show>
                        </Collapsible>

                        <Show when={auth()?.name === item.name ? auth() : undefined}>
                          {(a) => (
                            <div class="mt-2.5 border-t border-border/50 pt-2.5">
                              <Show when={a().url}>
                                <a
                                  href={a().url}
                                  target="_blank"
                                  rel="noreferrer"
                                  class="text-xs text-foreground underline"
                                >
                                  {t("mcp.auth.open")}
                                </a>
                              </Show>
                              <p class="mt-1 text-2xs text-muted-foreground">{t("mcp.auth.hint")}</p>
                              <div class="mt-2 flex items-center gap-2">
                                <TextFieldInput
                                  size="sm"
                                  class="min-w-0 flex-1 bg-background"
                                  placeholder={t("mcp.auth.code")}
                                  aria-label={t("mcp.auth.code")}
                                  value={authCode()}
                                  onInput={(e) => setAuthCode(e.currentTarget.value)}
                                />
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  disabled={busy() || !authCode().trim()}
                                  onClick={() => void submitAuth()}
                                >
                                  {t("mcp.auth.confirm")}
                                </Button>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="quiet"
                                  onClick={() => setAuth(undefined)}
                                >
                                  {t("confirm.cancel")}
                                </Button>
                              </div>
                            </div>
                          )}
                        </Show>
                      </div>
                    );
                  }}
                </For>
              </Show>
            )}
          </Show>
        </Card>

        <ConfirmDialog
          open={pendingDelete() !== undefined}
          title={t("settings.mcp.deleteTitle")}
          description={t("settings.mcp.deleteBody", { name: pendingDelete()?.name ?? "" })}
          confirmLabel={t("settings.mcp.delete")}
          cancelLabel={t("confirm.cancel")}
          pending={busyName() !== ""}
          onConfirm={() => void confirmDelete()}
          onCancel={() => setPendingDelete(undefined)}
        />
      </Group>
    </Show>
  );
}
