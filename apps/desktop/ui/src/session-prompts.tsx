import { createSignal, For, Show } from "solid-js";
import { folderLabel, respondQuestion, type PendingAsk, type PendingQuestion } from "./api";
import { Icon } from "./icons";
import { displayTitle } from "./session-title";
import { questionAllowsCustom, questionGroups } from "./question-payload";
import { DiffBlock } from "./diff";
import { JsonView } from "./json-view";
import { CodeTokens } from "./payload";
import { permissionView, type PermissionView } from "./permission-card";
import { t } from "./i18n";
import { explain, ServiceError, fadeSignal } from "./errors";
import { toolIcon } from "./transcript-format";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ChoiceCard } from "@/components/ui/choice-card";
import { TextFieldInput } from "@/components/ui/text-field";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";

/**
 * The top level of an object when every value is a single fact.
 *
 * Nested arrays or objects are a document and keep the tree view; a handful of
 * scalar fields is a sentence, and the card is asking someone to read it fast.
 */
function flatRows(input: Record<string, unknown>): { key: string; value: string }[] | undefined {
  const entries = Object.entries(input);
  if (entries.length === 0) return undefined;
  const rows: { key: string; value: string }[] = [];
  for (const [key, value] of entries) {
    if (typeof value === "string") {
      if (!value.trim()) continue;
      rows.push({ key, value });
    } else if (typeof value === "number" || typeof value === "boolean") {
      rows.push({ key, value: String(value) });
    } else {
      return undefined;
    }
  }
  return rows.length > 0 ? rows : undefined;
}

function askIcon(
  detail: PermissionView,
  tool: string,
  input: Record<string, unknown>,
): ReturnType<typeof toolIcon> {
  if (detail.kind === "command") return "terminal";
  if (detail.kind === "diff") return "pencil";
  if (detail.kind === "url") return "globe";
  if (detail.kind === "memory") return "list";
  if (detail.kind === "session_send") return "message";
  return toolIcon(tool, input);
}

export function AskCard(props: {
  ask: PendingAsk;
  /** Set when the ask belongs to a session this one opened, and names it. */
  from?: string;
  onRespond: (id: string, decision: "allow" | "deny", scope?: "once" | "always") => void;
}) {
  const detail = () => permissionView(props.ask);
  const [confirming, setConfirming] = createSignal<string>();
  const alwaysLabel = () => t(props.ask.local ? "permission.alwaysTool" : "permission.always");
  const scopeHint = () => {
    if (props.ask.fresh === true) return t("permission.scope.fresh");
    if (props.ask.local === undefined) return t("permission.scope.unknown");
    return t(props.ask.local ? "permission.scope.shared" : "permission.scope.backend");
  };
  const body = () => {
    const view = detail();
    if (view.kind === "command") {
      return (
        <pre class="max-h-36 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border/70 bg-code-surface px-3.5 py-3 font-mono text-xs leading-5">
          <CodeTokens source={view.command} label="sh" />
        </pre>
      );
    }
    if (view.kind === "paths") {
      // The folders are the ask; the command beside them is context, not the
      // decision. A single dump of both said neither.
      return (
        <div class="space-y-1.5">
          <ul class="max-h-32 space-y-0.5 overflow-auto">
            <For each={view.paths}>
              {(path) => (
                <li class="flex items-start gap-1.5 font-mono text-xs leading-5 text-foreground/90">
                  <Icon name="folder" class="mt-0.5 size-3 shrink-0 text-muted-foreground" />
                  <span class="min-w-0 break-all">{path}</span>
                </li>
              )}
            </For>
          </ul>
          <Show when={view.command}>
            <pre class="max-h-24 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border/60 bg-code-surface px-3 py-2 font-mono text-2xs leading-5 text-muted-foreground">
              {view.command}
            </pre>
          </Show>
        </div>
      );
    }
    if (view.kind === "diff") {
      return (
        <div class="overflow-hidden rounded-md border border-border/70 bg-code-surface">
          <Show when={view.path}>
            <p class="truncate border-b border-border px-2.5 py-1 font-mono text-2xs text-muted-foreground">{view.path}</p>
          </Show>
          <div class="max-h-48 overflow-auto">
            <DiffBlock patch={view.patch} />
          </div>
        </div>
      );
    }
    if (view.kind === "url") {
      return <p class="break-all font-mono text-xs leading-5 text-foreground/90">{view.url}</p>;
    }
    if (view.kind === "memory") {
      // The fact itself, in prose rather than as a shell command: this is
      // something the model will read in every later session, so the reader
      // approves it as a sentence.
      return (
        <p class="max-h-32 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border/70 bg-code-surface px-3.5 py-3 text-xs leading-6 text-foreground/90">
          {view.text}
        </p>
      );
    }
    if (view.kind === "session_send") {
      const targetTitle = displayTitle(view.target?.title) ?? view.sessionId;
      const targetDir = folderLabel(view.target?.workspace);
      return (
        <div class="space-y-2" data-session-send-ask="">
          <div class="flex flex-wrap items-center gap-2 text-xs">
            <span class="text-2xs text-muted-foreground">{t("permission.sessionSend.target")}</span>
            <a
              class="min-w-0 truncate font-medium text-foreground underline underline-offset-2"
              data-session-send-target=""
              href={`#/session/${encodeURIComponent(view.sessionId)}`}
              title={view.sessionId}
              aria-label={t("linked.open", { title: targetTitle })}
            >
              {targetTitle}
            </a>
            <Show when={view.sessionId && targetTitle !== view.sessionId}>
              <span class="font-mono text-2xs text-muted-foreground" title={view.sessionId}>
                {view.sessionId.length > 16 ? `…${view.sessionId.slice(-8)}` : view.sessionId}
              </span>
            </Show>
            <Show when={targetDir}>
              <span class="rounded bg-secondary/70 px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">
                {targetDir}
              </span>
            </Show>
          </div>
          <p class="text-xs text-muted-foreground">{t("permission.sessionSend.effect")}</p>
          <Show when={view.target?.auto_accept === true}>
            <div
              role="note"
              data-session-send-auto-warning=""
              class="flex items-start gap-1.5 rounded-md border border-event-permission/30 bg-event-permission/10 px-2.5 py-1.5 text-2xs leading-4 text-foreground"
            >
              <Icon name="alert" class="mt-0.5 size-3 shrink-0 text-event-permission" />
              <span>{t("permission.sessionSend.autoAcceptWarning")}</span>
            </div>
          </Show>
          <Show when={view.message}>
            <p class="max-h-36 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border/70 bg-code-surface px-3.5 py-2.5 text-xs leading-5 text-foreground/90">
              {view.message}
            </p>
          </Show>
        </div>
      );
    }
    // A flat object reads as a list of facts, not as a document: the braces,
    // quotes and indentation were most of what the card was showing.
    const rows = flatRows(props.ask.input);
    if (rows) {
      return (
        <ul class="max-h-32 space-y-0.5 overflow-auto">
          <For each={rows}>
            {(row) => (
              <li class="flex items-baseline gap-2">
                <span class="shrink-0 font-mono text-2xs text-muted-foreground">{row.key}</span>
                <span class="min-w-0 break-words font-mono text-xs leading-5 text-foreground/90">{row.value}</span>
              </li>
            )}
          </For>
        </ul>
      );
    }
    return (
      <div class="max-h-32 overflow-auto rounded-md border border-border/70 bg-code-surface px-3 py-2">
        <JsonView value={props.ask.input} />
      </div>
    );
  };
  return (
    <Card class="overflow-hidden border-event-permission/20">
      <div class="flex flex-wrap items-center gap-2.5 border-b border-event-permission/15 bg-event-permission/[0.04] px-3.5 py-2.5">
        <span class="flex size-7 shrink-0 items-center justify-center rounded-md border border-event-permission/15 bg-event-permission/10">
          <Icon name={askIcon(detail(), props.ask.tool, props.ask.input)} class="size-3.5 text-event-permission" />
        </span>
        <span class="min-w-0 truncate text-sm font-medium tracking-[-0.01em]" translate="no">{props.ask.tool}</span>
        <span class="ml-auto flex shrink-0 items-center gap-1.5 text-2xs text-event-permission">
          <span class="size-1.5 rounded-full bg-event-permission" />
          {t("permission.wants_to_run")}
        </span>
        <Show when={props.from}>
          <span class="-mt-0.5 basis-full pl-[38px] text-2xs text-muted-foreground">
            {t("prompt.from_child", { name: props.from ?? "" })}
          </span>
        </Show>
      </div>
      {/* No body means no frame: a tool with no arguments is its name and its
          two decisions, and an empty box under them was the whole complaint. */}
      <Show when={detail().kind !== "empty"}>
        <div class="px-3.5 py-3">{body()}</div>
      </Show>
      <p class="border-t border-border/80 px-3.5 py-2 text-2xs text-muted-foreground">
        {scopeHint()}
      </p>
      <div class="flex flex-wrap items-center gap-2 bg-secondary/20 px-3 py-2">
        <Button
          variant="ghost"
          size="sm"
          class="text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
          onClick={() => props.onRespond(props.ask.request_id, "deny")}
        >
          {t("permission.deny")}
        </Button>
        <div class="ml-auto flex flex-wrap justify-end gap-2">
          <Show when={props.ask.fresh !== true}>
            <Button
              variant="outline"
              size="sm"
              class="bg-card/40"
              onClick={() => setConfirming(props.ask.request_id)}
            >
              {alwaysLabel()}
            </Button>
          </Show>
          <Button size="sm" onClick={() => props.onRespond(props.ask.request_id, "allow", "once")}>
            {t("permission.once")}
          </Button>
        </div>
      </div>
      <ConfirmDialog
        open={confirming() !== undefined && confirming() === props.ask.request_id}
        title={t("permission.confirmAlways", { tool: props.ask.tool })}
        description={scopeHint()}
        confirmLabel={alwaysLabel()}
        cancelLabel={t("confirm.cancel")}
        onCancel={() => setConfirming(undefined)}
        onConfirm={() => {
          const id = confirming();
          setConfirming(undefined);
          if (id !== undefined && id === props.ask.request_id) props.onRespond(id, "allow", "always");
        }}
      />
    </Card>
  );
}

export function QuestionCard(props: { q: PendingQuestion; from?: string; onDone: () => void }) {
  // `/questions` arrives through a blind cast, so nothing checks its shape. An
  // entry with no `questions` used to throw on the next line — during setup,
  // before the dock could draw its error bar — and take the whole prompt area
  // with it: the agent keeps holding its turn waiting on an answer nobody can
  // see, and the region reads as empty rather than broken. Normalising here
  // keeps a malformed entry on screen and dismissible instead.
  const groups = questionGroups(props.q.questions);
  const [picks, setPicks] = createSignal<string[][]>(groups.map(() => []));
  const [custom, setCustom] = createSignal<string[]>(groups.map(() => ""));
  const [err, setErr] = fadeSignal("");

  const [sending, setSending] = createSignal(false);
  const toggle = (qi: number, label: string, multiple?: boolean) => {
    if (sending()) return;
    setPicks((all) =>
      all.map((cur, i) => {
        if (i !== qi) return cur;
        if (multiple) return cur.includes(label) ? cur.filter((x) => x !== label) : [...cur, label];
        return cur[0] === label ? [] : [label];
      }),
    );
  };

  const answers = () =>
    groups.map((question, i) => {
      const selected = picks()[i] ?? [];
      const extra = questionAllowsCustom(question) ? custom()[i]?.trim() : "";
      if (selected.length && extra) return [...selected, extra];
      if (selected.length) return selected;
      return extra ? [extra] : [];
    });

  const submit = async (decision: "reply" | "reject") => {
    if (sending()) return;
    const payload = decision === "reply" ? answers() : undefined;
    if (payload?.some((a) => a.length === 0)) {
      setErr(t("question.err.answer_each"));
      return;
    }
    setSending(true);
    setErr("");
    try {
      await respondQuestion(props.q.request_id, decision, payload);
      props.onDone();
    } catch (error) {
      if (error instanceof ServiceError && error.status === 404) props.onDone();
      else setErr(explain(error, decision === "reply" ? "error.question" : "error.dismissQuestion"));
    } finally {
      setSending(false);
    }
  };

  return (
    <Card class="overflow-hidden border-event-user/20">
      <Show when={props.from}>
        <div class="border-b border-border bg-secondary/40 px-3 py-1.5 text-2xs text-muted-foreground">
          {t("prompt.from_child", { name: props.from ?? "" })}
        </div>
      </Show>
      <Show
        when={groups.length > 0}
        fallback={
          <div class="px-3.5 py-3">
            <div class="text-sm text-destructive">{t("question.unreadable")}</div>
            <div class="mt-0.5 text-2xs leading-4 text-muted-foreground">
              {t("question.unreadable_hint")}
            </div>
          </div>
        }
      >
        <For each={groups}>
          {(question, qi) => (
            <div class="px-3.5 py-2" classList={{ "border-t border-border": qi() > 0 }}>
              <Show when={question.header}>
                <div class="mb-0.5 text-2xs font-medium text-muted-foreground">{question.header}</div>
              </Show>
              <p class="break-words text-sm leading-5 tracking-[-0.005em]">{question.question}</p>
              <div class="mt-1.5 space-y-1">
                <For each={question.options}>
                  {(opt) => {
                    const on = () => (picks()[qi()] ?? []).includes(opt.label);
                    return (
                      <ChoiceCard
                        mode="press"
                        class="py-1.5"
                        check
                        selected={on()}
                        onSelect={() => toggle(qi(), opt.label, question.multiple)}
                      >
                        <span class="block text-sm">{opt.label}</span>
                        <Show when={opt.description}>
                          <span class="block text-2xs leading-4 text-muted-foreground">{opt.description}</span>
                        </Show>
                      </ChoiceCard>
                    );
                  }}
                </For>
              </div>
              <Show when={questionAllowsCustom(question)}>
                <TextFieldInput
                  size="sm"
                  class="mt-1.5"
                  disabled={sending()}
                  aria-label={t("question.placeholder.custom")}
                  autocomplete="off"
                  placeholder={t("question.placeholder.custom")}
                  value={custom()[qi()] ?? ""}
                  onInput={(e) =>
                    setCustom((all) => all.map((v, i) => (i === qi() ? e.currentTarget.value : v)))
                  }
                />
              </Show>
            </div>
          )}
        </For>
      </Show>
      <div class="flex items-center gap-2 border-t border-border/80 bg-secondary/20 px-3 py-1.5">
        <Show when={err()}>
          <span role="alert" class="min-w-0 flex-1 break-words text-xs text-destructive">{err()}</span>
        </Show>
        <Button
          variant="ghost"
          size="sm"
          class="ml-auto text-muted-foreground"
          disabled={sending()}
          onClick={() => void submit("reject")}
        >
          {t("question.dismiss")}
        </Button>
        <Show when={groups.length > 0}>
          <Button size="sm" disabled={sending()} onClick={() => void submit("reply")}>
            {t("question.reply")}
          </Button>
        </Show>
      </div>
    </Card>
  );
}
