import { createResource, createSignal, For, Show } from "solid-js";
import { backendLabel, listTerminals } from "./api";
import { ManagedEngineRow } from "./engine-settings";
import { settled } from "./resource";
import { readMru } from "./session-switch";
import {
  isShellAvailable,
  readTerminalShell,
  shellChoices,
  writeTerminalShell,
} from "./terminal-shell";
import { t } from "./i18n";
import { Icon } from "./icons";
import { Button } from "@/components/ui/button";
import { Collapsible } from "@/components/ui/collapsible";
import { TextFieldInput } from "@/components/ui/text-field";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Card, Group, Row, Segmented, pickerTrigger } from "./settings-blocks";
import { endpointShort, type ConnectionsCtl } from "./use-connections";
import type { Connection, ConnectionAttempt } from "./api";
import { sourceColor } from "./source-color";
import { Tip } from "./tip";
import { readDiagnosticErrors } from "./diagnostics-api";

/** The tier a badge names, in the user's terms: where the machine is. */
function tierWord(tier: Connection["tier"]): string {
  if (tier === "remote") return t("connect.tier.remote");
  if (tier === "local") return t("connect.tier.local");
  return "";
}

/** Loopback is this machine — the same line the service draws for the tier. */
function loopbackUrl(raw: string): boolean {
  try {
    const host = new URL(raw).hostname.toLowerCase();
    return host === "localhost" || host === "::1" || host === "[::1]" || host.startsWith("127.");
  } catch {
    return false;
  }
}

function attemptLine(attempt: ConnectionAttempt): string {
  return endpointShort(attempt.endpoint);
}

/**
 * Which shell a new terminal opens with.
 *
 * The choices are the backend's, not PATH's: it is the backend that decides
 * what it will broker, and a binary it found but will not run is worse than one
 * it never mentioned. The list is read through the session you were last in,
 * because that is the only place a directory to ask about comes from — which is
 * also why the control is honest about having nothing to show before the first
 * session exists.
 *
 * A shell the backend has dropped is still shown, in its own name and in red.
 * Silently swapping it would report a preference the reader never chose.
 */
function TerminalShellPicker(props: { label: string; value: string; onChange: (name: string) => void }) {
  const [shells] = createResource(
    () => readMru()[0],
    async (sessionId) => (sessionId ? ((await listTerminals(sessionId)).shells ?? []) : []),
  );

  // A missing terminal plugin is an empty listing. `settled` keeps a later
  // refresh failure from throwing through the picker.
  const available = () => shellChoices(settled(shells) ?? []);
  const chosen = () => (props.value === "" ? t("terminal.shellBackend") : props.value);
  const missing = () =>
    props.value !== "" &&
    settled(shells) !== undefined &&
    !isShellAvailable(props.value, settled(shells)!);

  return (
    <div class="w-full">
      <DropdownMenu>
        <DropdownMenuTrigger class={pickerTrigger} aria-label={props.label}>
          <span class={`truncate ${props.value ? "font-mono text-xs" : ""} ${missing() ? "text-destructive" : ""}`}>
            {chosen()}
          </span>
          <Icon name="chevron" class="size-3 shrink-0 text-muted-foreground" />
        </DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem onSelect={() => props.onChange("")}>
            {t("terminal.shellBackend")}
          </DropdownMenuItem>
          <Show when={available().length > 0}>
            <DropdownMenuSeparator />
            <For each={available()}>
              {(shell) => (
                <DropdownMenuItem class="font-mono text-xs" onSelect={() => props.onChange(shell.name)}>
                  {shell.name}
                </DropdownMenuItem>
              )}
            </For>
          </Show>
        </DropdownMenuContent>
      </DropdownMenu>
      <Show when={missing()}>
        <p class="mt-1.5 text-2xs leading-4 text-destructive">
          {t("settings.shell.missing", { name: props.value })}
        </p>
      </Show>
    </div>
  );
}

const fieldLabel = "block text-2xs text-muted-foreground mb-1";

/**
 * Unified backend connections: the app-managed OpenCode engine, manually added
 * OpenCode servers / ACP agents, and failed/reconnecting addresses all live in
 * one list with one mental model. Adding a new connection stays collapsed behind
 * a header action until asked for.
 */
export function BackendSettings(props: { conns: ConnectionsCtl }) {
  const c = () => props.conns;
  const live = () => settled(c().conns)?.connections ?? [];
  const servers = () => live().filter((conn) => conn.placement !== "embed");
  const pending = () =>
    c()
      .attempts()
      .filter(
        (attempt) =>
          attempt.placement !== "embed" &&
          !live().some((conn) => conn.baseUrl === attempt.endpoint),
      );

  const [managedShown, setManagedShown] = createSignal(true);
  const [addOpen, setAddOpen] = createSignal(false);
  const [shellDefault, setShellDefault] = createSignal(readTerminalShell());
  const [authOpen, setAuthOpen] = createSignal(false);

  const [schemaDrift] = createResource(async () => {
    try {
      const res = await readDiagnosticErrors({ code: "schema.drift", since: "7d" });
      return res.errors.filter((e) => e.count >= 3);
    } catch {
      return [];
    }
  });
  const hasSchemaDrift = (conn: Connection) => {
    if (conn.backend !== "opencode") return false;
    const list = settled(schemaDrift) ?? [];
    return list.some(
      (entry) => !entry.sample.context?.backend || entry.sample.context.backend === conn.baseUrl,
    );
  };

  const pluginsMissingLine = (conn: Connection) => (
    <Show when={conn.plugins === false}>
      <p class="mt-1.5 flex items-start gap-1.5 text-2xs leading-4 text-muted-foreground">
        <Icon name="alert" class="mt-0.5 size-3 shrink-0" />
        <span>{t("settings.backends.pluginsMissing")}</span>
      </p>
    </Show>
  );

  const hasAuth = () => c().connUser() !== "" || c().connPass() !== "";
  const listEmpty = () => !managedShown() && servers().length === 0 && pending().length === 0;
  const showAddForm = () => addOpen() || listEmpty();

  const remoteNotice = () => {
    if (c().connKind() !== "opencode") return false;
    const raw = c().connUrl().trim();
    if (!raw) return false;
    try {
      new URL(raw);
    } catch {
      return false;
    }
    return !loopbackUrl(raw);
  };

  const submitConnect = async () => {
    const res = await c().connect();
    if (res !== false && !c().connErr()) {
      setAddOpen(false);
      setAuthOpen(false);
    }
  };

  return (
    <>
      <Group
        label={t("settings.backends.list")}
        hint={servers().length > 0 ? t("settings.backends.history") : undefined}
        aside={
          <Button
            type="button"
            size="xs"
            variant="outline"
            class="gap-1"
            aria-expanded={showAddForm()}
            onClick={() => setAddOpen((open) => !open)}
          >
            <Icon name={showAddForm() ? "x" : "plus"} class="size-3" />
            {showAddForm() ? t("action.dismissConnect") : t("settings.backends.add")}
          </Button>
        }
      >
        <Card class="px-0">
          <ManagedEngineRow
            conns={props.conns}
            hasSchemaDrift={hasSchemaDrift}
            onPresence={setManagedShown}
          />

          <For each={servers()}>
            {(conn) => (
              <div class="px-4 py-3">
                <div class="flex flex-col gap-2.5 @min-[560px]/main:flex-row @min-[560px]/main:items-center @min-[560px]/main:gap-3">
                  <div class="flex shrink-0 items-center gap-2.5">
                    <span class="size-1.5 shrink-0 rounded-full bg-status-active" />
                    <Show when={conn.color !== undefined}>
                      <span
                        class="h-3.5 w-[3px] shrink-0 rounded-full"
                        style={{ "background-color": sourceColor(conn.color!) }}
                        data-source-color={conn.color}
                      />
                    </Show>
                    <span class="text-sm font-medium">{backendLabel(conn.backend)}</span>
                    <Show when={tierWord(conn.tier)}>
                      {(word) => (
                        <span class="whitespace-nowrap rounded-sm bg-secondary/60 px-1.5 py-0.5 text-2xs text-muted-foreground">
                          {word()}
                        </span>
                      )}
                    </Show>
                  </div>
                  <span
                    class="min-w-0 truncate font-mono text-2xs text-muted-foreground @min-[560px]/main:flex-1"
                    title={conn.baseUrl}
                  >
                    {conn.baseUrl}
                  </span>
                  <div class="flex shrink-0 flex-wrap items-center gap-2">
                    <Show when={live().length > 1 && c().newSessionConnection() !== conn.id}>
                      <Tip label={t("settings.backends.useForNewHint")}>
                        <Button size="sm" variant="quiet" onClick={() => c().chooseNewConn(conn.id)}>
                          {t("settings.backends.useForNew")}
                        </Button>
                      </Tip>
                    </Show>
                    <Show when={live().length > 1 && c().newSessionConnection() === conn.id}>
                      <Tip label={t("settings.backends.useForNewHint")}>
                        <span class="text-2xs text-muted-foreground">{t("sidebar.backend.newTarget")}</span>
                      </Tip>
                    </Show>
                    <Button size="sm" variant="outline" onClick={() => c().disconnect(conn.id)}>
                      {t("settings.backends.disconnect")}
                    </Button>
                  </div>
                </div>
                {pluginsMissingLine(conn)}
                <Show when={hasSchemaDrift(conn)}>
                  <p class="mt-1.5 text-2xs leading-4 text-muted-foreground">
                    {t("settings.backends.schemaDrift")}
                  </p>
                </Show>
              </div>
            )}
          </For>

          <For each={pending()}>
            {(attempt) => (
              <div class="flex flex-col gap-2.5 px-4 py-3 @min-[560px]/main:flex-row @min-[560px]/main:items-center @min-[560px]/main:gap-3">
                <div class="flex min-w-0 items-center gap-2.5 @min-[560px]/main:flex-1">
                  <span
                    aria-hidden="true"
                    class={`size-1.5 shrink-0 rounded-full ${
                      attempt.phase === "retrying" ? "bg-status-cancelled" : "bg-status-error"
                    }`}
                  />
                  <span class="min-w-0 truncate text-sm">
                    <span class="font-medium">{backendLabel(attempt.backend)}</span>
                    <span class="font-mono text-2xs text-muted-foreground">
                      {" "}
                      · {attemptLine(attempt)}
                    </span>
                  </span>
                </div>
                <div class="flex shrink-0 items-center gap-2">
                  <span class="text-2xs text-muted-foreground">
                    {attempt.phase === "retrying"
                      ? t("sidebar.backend.connecting")
                      : t("sidebar.backend.failed")}
                  </span>
                  <Show when={attempt.phase === "failed"}>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => c().forget(attempt.endpoint)}
                    >
                      {t("settings.backends.forget")}
                    </Button>
                  </Show>
                </div>
              </div>
            )}
          </For>

          <Show when={listEmpty()}>
            <p class="px-4 py-3 text-sm text-muted-foreground">{t("settings.backends.empty")}</p>
          </Show>
        </Card>

        <Collapsible open={showAddForm()}>
          <Card class="mt-3">
            <div class="py-3">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <Segmented
                  label={t("settings.backends.add")}
                  value={c().connKind()}
                  onChange={(id) => c().setConnKind(id as "opencode" | "acp")}
                  options={[
                    { id: "opencode", label: t("connect.kind.opencode") },
                    { id: "acp", label: t("connect.kind.acp") },
                  ]}
                />
                <p class="text-2xs text-muted-foreground">{t("settings.backends.add.hint")}</p>
              </div>
            </div>

            <div class="space-y-3 py-3">
              <Show
                when={c().connKind() === "acp"}
                fallback={
                  <>
                    <div>
                      <label class={fieldLabel} for="connect-url">
                        {t("connect.form.url")}
                      </label>
                      <TextFieldInput
                        id="connect-url"
                        size="sm"
                        mono
                        value={c().connUrl()}
                        onInput={(e) => c().setConnUrl(e.currentTarget.value)}
                        class="bg-background"
                        placeholder="http://127.0.0.1:4096"
                      />
                    </div>
                    <div>
                      <label class={fieldLabel} for="connect-name">
                        {t("connect.form.name")}
                      </label>
                      <TextFieldInput
                        id="connect-name"
                        size="sm"
                        value={c().connName()}
                        onInput={(e) => c().setConnName(e.currentTarget.value)}
                        class="bg-background"
                      />
                    </div>
                    <div>
                      <Button
                        type="button"
                        variant="quiet"
                        size="xs"
                        class="-ml-2 gap-1.5"
                        aria-expanded={authOpen()}
                        onClick={() => setAuthOpen((open) => !open)}
                      >
                        <Icon
                          name="chevron"
                          class={`size-2.5 transition-transform ${authOpen() ? "" : "-rotate-90"}`}
                        />
                        {t("connect.form.auth")}
                        <Show when={!authOpen() && hasAuth()}>
                          <span class="text-muted-foreground">{t("connect.form.authFilled")}</span>
                        </Show>
                      </Button>
                      <Collapsible open={authOpen()}>
                        <p class="mt-1 text-2xs leading-4 text-muted-foreground">
                          {t("connect.form.authHint")}
                        </p>
                        <div class="mt-2 grid grid-cols-2 gap-2 @max-[560px]/main:grid-cols-1">
                          <div>
                            <label class={fieldLabel} for="connect-user">
                              {t("connect.form.user")}
                            </label>
                            <TextFieldInput
                              id="connect-user"
                              size="sm"
                              autocomplete="off"
                              value={c().connUser()}
                              onInput={(e) => c().setConnUser(e.currentTarget.value)}
                              class="bg-background"
                            />
                          </div>
                          <div>
                            <label class={fieldLabel} for="connect-pass">
                              {t("connect.form.password")}
                            </label>
                            <TextFieldInput
                              id="connect-pass"
                              size="sm"
                              type="password"
                              autocomplete="off"
                              value={c().connPass()}
                              onInput={(e) => c().setConnPass(e.currentTarget.value)}
                              class="bg-background"
                            />
                          </div>
                        </div>
                      </Collapsible>
                    </div>
                    <Show when={remoteNotice()}>
                      <p class="flex items-start gap-1.5 text-2xs text-muted-foreground">
                        <Icon name="alert" class="mt-0.5 size-3 shrink-0" />
                        <span>{t("connect.remoteNotice")}</span>
                      </p>
                    </Show>
                  </>
                }
              >
                <div>
                  <label class={fieldLabel} for="connect-cmd">
                    {t("connect.form.command")}
                  </label>
                  <TextFieldInput
                    id="connect-cmd"
                    size="sm"
                    mono
                    value={c().connCmd()}
                    onInput={(e) => c().setConnCmd(e.currentTarget.value)}
                    class="bg-background"
                    placeholder="opencode acp"
                  />
                </div>
                <div>
                  <label class={fieldLabel} for="connect-name">
                    {t("connect.form.name")}
                  </label>
                  <TextFieldInput
                    id="connect-name"
                    size="sm"
                    value={c().connName()}
                    onInput={(e) => c().setConnName(e.currentTarget.value)}
                    class="bg-background"
                  />
                </div>
              </Show>
            </div>

            <div class="py-3">
              <Show when={c().connErr()}>
                <p role="alert" class="mb-2 flex items-center gap-1.5 text-2xs text-destructive">
                  <Icon name="alert" class="size-3 shrink-0" />
                  {c().connErr()}
                </p>
              </Show>
              <div class="flex justify-end gap-2">
                <Show when={!listEmpty()}>
                  <Button type="button" size="sm" variant="outline" onClick={() => setAddOpen(false)}>
                    {t("action.dismissConnect")}
                  </Button>
                </Show>
                <Button
                  size="sm"
                  disabled={
                    c().connecting() ||
                    !(c().connKind() === "acp" ? c().connCmd().trim() : c().connUrl().trim())
                  }
                  onClick={() => void submitConnect()}
                >
                  {c().connecting() ? t("action.connecting") : t("action.connect")}
                </Button>
              </div>
            </div>
          </Card>
        </Collapsible>
      </Group>

      <Group label={t("settings.shell.group")}>
        <Card>
          <Row label={t("settings.shell.title")} hint={t("settings.shell.hint")}>
            <TerminalShellPicker
              label={t("settings.shell.title")}
              value={shellDefault()}
              onChange={(name) => {
                setShellDefault(name);
                writeTerminalShell(name);
              }}
            />
          </Row>
        </Card>
      </Group>
    </>
  );
}
