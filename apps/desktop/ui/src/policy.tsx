import { createEffect, createMemo, createResource, createSignal, For, Show, type JSX } from "solid-js";
import { createStore, produce } from "solid-js/store";
import {
  clearPolicy,
  getJson,
  savePolicy,
  testPolicy,
  type Policy,
  type PolicyDecision,
  type PolicyResponse,
  type PolicyRule,
} from "./api";
import { t, tn } from "./i18n";
import { settled } from "./resource";
import { explain, fadeSignal } from "./errors";
import { copyText } from "./clipboard";
import type { MessageKey } from "./locales/zh";
import { Icon } from "./icons";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { TextFieldInput } from "@/components/ui/text-field";
import { Picker } from "@/components/ui/picker";
import { POLICY_PRESETS, nextRuleId, type PolicyPreset } from "./policy-presets";
import { Card, Group, Row, Segmented } from "./settings-blocks";

// editing model: `when` is a Record in CASF but easier to edit as flat rows
interface CondRow {
  path: string;
  op: "equals" | "matches" | "glob";
  value: string;
}
interface RuleDraft {
  id: string;
  effect: PolicyRule["effect"];
  tool: string;
  reason: string;
  conds: CondRow[];
}
interface Draft {
  default: Policy["default"];
  rules: RuleDraft[];
}

const parseScalar = (v: string): string | number | boolean => {
  try {
    return JSON.parse(v) as string | number | boolean;
  } catch {
    return v;
  }
};

function ruleToDraft(r: PolicyRule): RuleDraft {
  return {
    id: r.id,
    effect: r.effect,
    tool: r.tool,
    reason: r.reason ?? "",
    conds: Object.entries(r.when ?? {}).flatMap(([path, c]) =>
      (Object.entries(c) as [CondRow["op"], unknown][]).map(([op, v]) => ({
        path,
        op,
        value: typeof v === "string" ? v : JSON.stringify(v),
      })),
    ),
  };
}

function fromPolicy(p: Policy): Draft {
  return {
    default: p.default,
    rules: p.rules.map(ruleToDraft),
  };
}

function toPolicy(d: Draft): Policy {
  return {
    version: 1,
    default: d.default,
    rules: d.rules
      .filter((r) => r.id.trim() && r.tool.trim())
      .map((r) => {
        const when = Object.fromEntries(
          r.conds
            .filter((c) => c.path.trim())
            .map((c) => [
              c.path.trim(),
              { [c.op]: c.op === "equals" ? parseScalar(c.value) : c.value },
            ]),
        );
        return {
          id: r.id.trim(),
          effect: r.effect,
          tool: r.tool.trim(),
          reason: r.reason.trim() || undefined,
          when: Object.keys(when).length ? when : undefined,
        };
      }),
  };
}

/**
 * Effect names are wire values as well as words. The map carries the dictionary
 * key so the `<option>` text can be translated; `value=` still sends the raw key
 * to the backend.
 */
const EFFECT_LABEL: Record<PolicyRule["effect"], MessageKey> = {
  allow: "policy.rule.effect.allow",
  deny: "policy.rule.effect.deny",
  ask: "policy.rule.effect.ask",
};

const EFFECT_BADGE: Record<PolicyRule["effect"], string> = {
  allow: "bg-status-active/15 text-status-active",
  deny: "bg-destructive/15 text-destructive",
  ask: "bg-event-permission/15 text-event-permission",
};

const EFFECT_DOT: Record<PolicyRule["effect"], string> = {
  allow: "bg-status-active",
  deny: "bg-destructive",
  ask: "bg-event-permission",
};

const DECISION_CLS: Record<PolicyDecision["decision"], string> = {
  allow: "text-status-active",
  deny: "text-destructive",
  ask: "text-event-permission",
};

const OP_GLYPH: Record<CondRow["op"], string> = {
  glob: ":",
  matches: "~",
  equals: "=",
};

const fieldPicker =
  "h-8 max-w-none rounded-md border border-border bg-background px-2 font-sans text-xs text-foreground hover:bg-secondary/40";

function RuleItem(props: {
  index: number;
  draft: Draft;
  expanded: boolean;
  onToggle: () => void;
  setDraft: (fn: (d: Draft) => void) => void;
  remove: () => void;
}) {
  const rule = () => props.draft.rules[props.index]!;
  const setRule = (fn: (r: RuleDraft) => void) =>
    props.setDraft((d) => {
      fn(d.rules[props.index]!);
    });

  const effectCls = () =>
    rule().effect === "deny"
      ? "text-destructive"
      : rule().effect === "allow"
        ? "text-status-active"
        : "text-event-permission";

  const validConds = () => rule().conds.filter((c) => c.path.trim() || c.value.trim());

  return (
    <div class="group/rule">
      {/* Compact single-row summary: high density at rest, click to expand */}
      <div class="flex items-center gap-2 px-3 py-2 transition-colors hover:bg-secondary/35">
        <Button
          type="button"
          variant="quiet"
          aria-expanded={props.expanded}
          class="h-auto min-w-0 flex-1 justify-start gap-2.5 px-1 py-0.5 text-left font-normal hover:bg-transparent"
          onClick={props.onToggle}
        >
          <span
            class={`w-10 shrink-0 rounded-sm py-0.5 text-center text-[11px] font-medium leading-none ${EFFECT_BADGE[rule().effect]}`}
          >
            {t(EFFECT_LABEL[rule().effect])}
          </span>
          <span class="min-w-0 flex-1">
            <span class="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span
                class={`truncate font-mono text-xs font-medium ${
                  rule().tool.trim() ? "text-foreground" : "text-faint-foreground italic"
                }`}
              >
                {rule().tool.trim() || t("policy.rule.untitled")}
              </span>
              <For each={validConds().slice(0, 2)}>
                {(cond) => (
                  <code class="max-w-56 truncate rounded-sm border border-border/80 bg-secondary/50 px-1.5 py-px font-mono text-[11px] text-muted-foreground">
                    {cond.path || "*"}
                    {OP_GLYPH[cond.op]}
                    {cond.value}
                  </code>
                )}
              </For>
              <Show when={validConds().length > 2}>
                <span class="font-mono text-[11px] text-faint-foreground">+{validConds().length - 2}</span>
              </Show>
            </span>
            <Show when={rule().reason.trim() || rule().id.trim()}>
              <span class="mt-0.5 block truncate text-2xs leading-4 text-faint-foreground">
                {rule().reason.trim() || rule().id.trim()}
              </span>
            </Show>
          </span>
          <Icon
            name="chevron"
            class={`size-3.5 shrink-0 text-faint-foreground transition-transform ${
              props.expanded ? "rotate-180 text-foreground" : "-rotate-90"
            }`}
          />
        </Button>
        <Button
          type="button"
          size="icon-xs"
          variant="icon"
          class="shrink-0 text-faint-foreground hover:bg-destructive/10 hover:text-destructive"
          aria-label={t("policy.action.remove")}
          onClick={props.remove}
        >
          <Icon name="x" class="size-3.5" />
        </Button>
      </div>

      {/* Inline expanded editor */}
      <Show when={props.expanded}>
        <div class="mx-3 mb-3 space-y-2.5 rounded-md border border-border bg-secondary/20 p-3">
          <div class="flex items-center gap-2">
            <Picker
              label={t(EFFECT_LABEL[rule().effect])}
              value={rule().effect}
              class={`${fieldPicker} w-20 shrink-0 ${effectCls()}`}
              options={(Object.keys(EFFECT_LABEL) as RuleDraft["effect"][]).map((fx) => ({
                value: fx,
                label: t(EFFECT_LABEL[fx]),
              }))}
              onChange={(value) => setRule((r) => (r.effect = value as RuleDraft["effect"]))}
            />
            <TextFieldInput
              size="sm"
              mono
              class="flex-1 bg-background"
              aria-label={t("policy.field.tool")}
              placeholder="bash"
              title={t("policy.field.toolHint")}
              value={rule().tool}
              onInput={(e) => setRule((r) => (r.tool = e.currentTarget.value))}
            />
          </div>

          <div class="grid gap-2.5 @min-[560px]/main:grid-cols-2">
            <label class="flex flex-col gap-1">
              <span class="text-2xs text-muted-foreground">{t("policy.field.ruleId")}</span>
              <TextFieldInput
                size="sm"
                mono
                class="bg-background"
                aria-label={t("policy.field.ruleId")}
                value={rule().id}
                onInput={(e) => setRule((r) => (r.id = e.currentTarget.value))}
              />
            </label>
            <label class="flex flex-col gap-1">
              <span class="text-2xs text-muted-foreground">{t("policy.field.reason")}</span>
              <TextFieldInput
                size="sm"
                class="bg-background"
                placeholder={t("policy.field.reasonPlaceholder")}
                value={rule().reason}
                onInput={(e) => setRule((r) => (r.reason = e.currentTarget.value))}
              />
            </label>
          </div>

          <div class="border-t border-border/70 pt-2.5">
            <div class="flex items-center justify-between gap-3">
              <span class="text-2xs text-muted-foreground">
                {t("policy.conditions.title")}
                <span class="ml-2 text-faint-foreground">{t("policy.conditions.hint")}</span>
              </span>
              <Button
                type="button"
                size="xs"
                variant="quiet"
                class="shrink-0"
                onClick={() => setRule((r) => r.conds.push({ path: "", op: "glob", value: "" }))}
              >
                <Icon name="plus" class="size-3" />
                {t("policy.conditions.add")}
              </Button>
            </div>
            <Show when={rule().conds.length > 0}>
              <div class="mt-2 space-y-1.5">
                <For each={rule().conds}>
                  {(c, ci) => (
                    <div class="flex items-center gap-1.5">
                      <TextFieldInput
                        size="sm"
                        mono
                        class="w-32 bg-background"
                        aria-label={t("policy.conditions.title")}
                        placeholder="command"
                        value={c.path}
                        onInput={(e) => setRule((r) => (r.conds[ci()]!.path = e.currentTarget.value))}
                      />
                      <Picker
                        label={t("policy.conditions.title")}
                        value={c.op}
                        class={`${fieldPicker} w-[5.25rem]`}
                        options={[
                          { value: "glob", label: "glob" },
                          { value: "matches", label: "regex" },
                          { value: "equals", label: "equals" },
                        ]}
                        onChange={(value) => setRule((r) => (r.conds[ci()]!.op = value as CondRow["op"]))}
                      />
                      <TextFieldInput
                        size="sm"
                        mono
                        class="min-w-0 flex-1 bg-background"
                        placeholder={c.op === "equals" ? "true" : c.op === "matches" ? "\\brm\\b" : "*.env"}
                        value={c.value}
                        onInput={(e) => setRule((r) => (r.conds[ci()]!.value = e.currentTarget.value))}
                      />
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="icon"
                        class="shrink-0 text-faint-foreground hover:bg-destructive/10 hover:text-destructive"
                        aria-label={t("policy.action.remove")}
                        onClick={() => setRule((r) => r.conds.splice(ci(), 1))}
                      >
                        <Icon name="x" class="size-3.5" />
                      </Button>
                    </div>
                  )}
                </For>
              </div>
            </Show>
          </div>
        </div>
      </Show>
    </div>
  );
}

export function PolicyEditor() {
  const [saved, { refetch }] = createResource(() => getJson<PolicyResponse>("/policy"));
  const [draft, setDraftRaw] = createStore<Draft>({ default: "ask", rules: [] });
  const setDraft = (fn: (d: Draft) => void) => setDraftRaw(produce(fn));
  const [expandedIndex, setExpandedIndex] = createSignal<number | null>(null);
  const [err, setErr] = fadeSignal("");
  const [notice, setNotice] = fadeSignal("");
  const [fileNotice, setFileNotice] = fadeSignal("");
  const [saving, setSaving] = createSignal(false);
  const [clearing, setClearing] = createSignal(false);
  const [confirmClear, setConfirmClear] = createSignal(false);
  const [testTool, setTestTool] = createSignal("bash");
  const [testInput, setTestInput] = createSignal('{"command": "ls -la"}');
  const [testResult, setTestResult] = createSignal<PolicyDecision | null>(null);
  const [testErr, setTestErr] = fadeSignal("");

  const dirty = createMemo(() => {
    const response = settled(saved);
    if (!response) return false;
    const baseline = response.policy ? fromPolicy(response.policy) : { default: "ask", rules: [] };
    return JSON.stringify(draft) !== JSON.stringify(baseline);
  });
  const postureHint = (): MessageKey => `policy.posture.${draft.default}.hint`;
  const activeRuleIds = createMemo(() => new Set(draft.rules.map((rule) => rule.id.trim())));

  createEffect(() => {
    if (saved.error) return;
    const policy = settled(saved)?.policy;
    if (policy) {
      setDraftRaw(fromPolicy(policy));
      setExpandedIndex(null);
    }
  });

  const addRule = () => {
    setErr("");
    setNotice("");
    const id = nextRuleId(draft.rules.map((r) => r.id));
    const nextIndex = draft.rules.length;
    setDraft((d) => d.rules.push({ id, effect: "allow", tool: "", reason: "", conds: [] }));
    setExpandedIndex(nextIndex);
  };

  const togglePreset = (preset: PolicyPreset) => {
    setErr("");
    setNotice("");
    const existing = draft.rules.findIndex((r) => r.id.trim() === preset.id);
    if (existing >= 0) {
      setDraft((d) => d.rules.splice(existing, 1));
      setExpandedIndex((current) =>
        current === null ? null : current === existing ? null : current > existing ? current - 1 : current,
      );
      return;
    }
    setDraft((d) => d.rules.push(ruleToDraft(preset.rule)));
  };

  const removeRule = (index: number) => {
    setDraft((d) => d.rules.splice(index, 1));
    setExpandedIndex((current) =>
      current === null ? null : current === index ? null : current > index ? current - 1 : current,
    );
  };

  const reset = () => {
    const policy = settled(saved)?.policy;
    setDraftRaw(policy ? fromPolicy(policy) : { default: "ask", rules: [] });
    setExpandedIndex(null);
    setErr("");
    setNotice("");
  };

  const save = async () => {
    setSaving(true);
    setErr("");
    setNotice("");
    try {
      await savePolicy(toPolicy(draft));
      await refetch();
      if (!saved.error) setNotice("policy.notice.saved");
    } catch (e) {
      setErr(explain(e, "error.policySave"));
    } finally {
      setSaving(false);
    }
  };

  const clear = async () => {
    setClearing(true);
    setErr("");
    setNotice("");
    try {
      await clearPolicy();
      await refetch();
      setDraftRaw({ default: "ask", rules: [] });
      setExpandedIndex(null);
      if (!saved.error) setNotice("policy.notice.cleared");
    } catch (e) {
      setErr(explain(e, "error.policyReset"));
    } finally {
      setClearing(false);
      setConfirmClear(false);
    }
  };

  const copyFile = async () => {
    const file = settled(saved)?.file;
    if (file) setFileNotice((await copyText(file)) ? "policy.file.copied" : "error.copy");
  };

  const runTest = async () => {
    setTestErr("");
    setTestResult(null);
    let input: Record<string, unknown>;
    try {
      input = JSON.parse(testInput()) as Record<string, unknown>;
    } catch {
      setTestErr(t("policy.err.invalidJson"));
      return;
    }
    try {
      setTestResult(await testPolicy({ tool: testTool(), input, policy: toPolicy(draft) }));
    } catch (e) {
      setTestErr(explain(e, "error.policyTest"));
    }
  };

  return (
    <Show
      when={settled(saved)}
      fallback={
        <Group label={t("settings.permission.title")} hint={t("policy.hint")}>
          <Card>
            <Show when={saved.error} fallback={<p role="status" class="py-3 text-sm text-muted-foreground">{t("policy.loading")}</p>}>
              <div role="alert" class="flex items-center justify-between gap-3 py-3 text-sm text-destructive">
                {explain(saved.error, "error.policyLoad")}
                <Button size="sm" variant="outline" onClick={() => void refetch()}>{t("session.retry")}</Button>
              </div>
            </Show>
          </Card>
        </Group>
      }
    >
      <Group label={t("settings.permission.title")} hint={t("policy.hint")}>
        <Card>
          <Show when={saved.error}>
            <p role="alert" class="py-2 text-xs text-destructive">{t("error.policyRefresh")}</p>
          </Show>
          <Row label={t("policy.default.label")} hint={t(postureHint())}>
            <Segmented
              label={t("policy.default.label")}
              value={draft.default}
              options={[
                { id: "ask", label: t("policy.posture.ask") },
                { id: "allow", label: t("policy.posture.allow") },
                { id: "deny", label: t("policy.posture.deny") },
              ]}
              onChange={(id) => {
                setDraftRaw("default", id as Draft["default"]);
                setNotice("");
              }}
            />
          </Row>
        </Card>
      </Group>

      <Group
        label={t("policy.rules.title")}
        hint={tn("policy.rules.count", draft.rules.length)}
        aside={
          <Button type="button" size="sm" variant="outline" onClick={addRule}>
            <Icon name="plus" class="size-3.5" />
            {t("policy.action.addRule")}
          </Button>
        }
      >
        <Card class="px-0">
          <Show
            when={draft.rules.length > 0}
            fallback={
              <EmptyState
                icon="shield"
                layout="inline"
                class="px-4 py-5"
                title={t("policy.rules.emptyTitle")}
                description={t("policy.rules.empty")}
              />
            }
          >
            <For each={draft.rules}>
              {(_r, i) => (
                <RuleItem
                  index={i()}
                  draft={draft}
                  expanded={expandedIndex() === i()}
                  onToggle={() => setExpandedIndex((current) => (current === i() ? null : i()))}
                  setDraft={setDraft}
                  remove={() => removeRule(i())}
                />
              )}
            </For>
          </Show>
        </Card>

        <div class="mt-3 surface-card rounded-lg border border-border bg-card p-3.5">
          <div class="flex items-baseline justify-between gap-2">
            <span class="text-xs font-medium text-foreground">{t("policy.presets.title")}</span>
            <span class="text-2xs text-faint-foreground">{t("policy.presets.hint")}</span>
          </div>
          <div class="mt-2.5 grid gap-1.5 @min-[560px]/main:grid-cols-2">
            <For each={POLICY_PRESETS}>
              {(preset) => {
                const on = () => activeRuleIds().has(preset.id);
                return (
                  <Button
                    type="button"
                    variant="quiet"
                    aria-pressed={on()}
                    class={`h-auto w-full items-center justify-between gap-2.5 rounded-md border px-2.5 py-2 text-left whitespace-normal transition-colors ${
                      on()
                        ? "border-primary/40 bg-primary/8 hover:bg-primary/12"
                        : "border-border bg-background/50 hover:bg-secondary/50"
                    }`}
                    onClick={() => togglePreset(preset)}
                  >
                    <span class="flex min-w-0 flex-1 items-start gap-2">
                      <span
                        class={`mt-1.5 size-1.5 shrink-0 rounded-full ${EFFECT_DOT[preset.rule.effect]}`}
                        aria-hidden="true"
                      />
                      <span class="min-w-0 flex-1">
                        <span class="block truncate text-xs font-medium text-foreground">
                          {t(preset.titleKey)}
                        </span>
                        <span class="mt-0.5 block truncate text-2xs leading-4 text-muted-foreground">
                          {t(preset.descKey)}
                        </span>
                      </span>
                    </span>
                    <Icon
                      name={on() ? "check" : "plus"}
                      class={`size-3.5 shrink-0 ${on() ? "text-primary" : "text-faint-foreground"}`}
                    />
                  </Button>
                );
              }}
            </For>
          </div>
        </div>
      </Group>

      <Show when={err() || notice()}>
        <div class="mt-3">
          <Show when={err()}>
            <p class="flex items-center gap-1.5 text-2xs text-destructive">
              <Icon name="alert" class="size-3 shrink-0" />
              {err()}
            </p>
          </Show>
          <Show when={notice()}>
            <p role="status" class="flex items-center gap-1.5 text-2xs text-muted-foreground">
              <Icon name="check" class="size-3 shrink-0" />
              {t(notice() as MessageKey)}
            </p>
          </Show>
        </div>
      </Show>

      <div class="mt-6 space-y-3">
        <Disclosure title={t("policy.test.title")} hint={t("policy.test.hint")}>
          <div class="flex flex-col gap-3 @min-[560px]/main:flex-row @min-[560px]/main:items-end">
            <div>
              <label class="mb-1 block text-2xs text-muted-foreground" for="policy-test-tool">
                {t("policy.test.tool")}
              </label>
              <TextFieldInput
                id="policy-test-tool"
                size="sm"
                mono
                class="w-28"
                placeholder="bash"
                value={testTool()}
                onInput={(e) => setTestTool(e.currentTarget.value)}
              />
            </div>
            <div class="min-w-0 flex-1">
              <label class="mb-1 block text-2xs text-muted-foreground" for="policy-test-input">
                {t("policy.test.input")}
              </label>
              <TextFieldInput
                id="policy-test-input"
                size="sm"
                mono
                class="w-full"
                value={testInput()}
                onInput={(e) => setTestInput(e.currentTarget.value)}
              />
            </div>
            <Button variant="outline" size="sm" class="shrink-0" onClick={() => void runTest()}>
              {t("policy.test.run")}
            </Button>
          </div>

          <Show when={testResult() || testErr()}>
            <div class="mt-3 border-t border-border pt-3">
              <Show when={testResult()}>
                {(d) => (
                  <div class="text-xs">
                    <span class={`font-medium ${DECISION_CLS[d().decision]}`}>
                      {t(EFFECT_LABEL[d().decision])}
                    </span>
                    <Show when={d().rule_id}>
                      <span class="text-muted-foreground">
                        {t("policy.test.via")}
                        <span class="font-mono text-foreground">{d().rule_id}</span>
                      </span>
                    </Show>
                    <Show when={d().reason}>
                      <p class="mt-1 text-2xs text-muted-foreground">{d().reason}</p>
                    </Show>
                  </div>
                )}
              </Show>
              <Show when={testErr()}>
                <p class="flex items-center gap-1.5 text-2xs text-destructive">
                  <Icon name="alert" class="size-3 shrink-0" />
                  {testErr()}
                </p>
              </Show>
            </div>
          </Show>
        </Disclosure>

        <Disclosure title={t("policy.advanced.title")} hint={t("policy.advanced.hint")}>
          <div class="flex flex-col gap-3 @min-[560px]/main:flex-row @min-[560px]/main:items-center @min-[560px]/main:justify-between">
            <div class="min-w-0">
              <p class="text-sm font-medium text-foreground">{t("policy.file.title")}</p>
              <p class="mt-0.5 text-2xs leading-4 text-muted-foreground">{t("policy.file.hint")}</p>
            </div>
            <div class="flex shrink-0 items-center gap-2">
              <Show when={settled(saved)?.file}>
                <code class="max-w-40 truncate font-mono text-2xs text-muted-foreground" title={settled(saved)!.file!}>
                  policy.json
                </code>
                <Button type="button" size="sm" variant="outline" onClick={() => void copyFile()}>
                  {fileNotice() ? t(fileNotice() as MessageKey) : t("policy.file.copy")}
                </Button>
              </Show>
            </div>
          </div>

          <Show when={draft.rules.length > 0 || draft.default !== "ask"}>
            <div class="mt-4 flex flex-col gap-3 rounded-lg border border-destructive/20 bg-destructive/5 p-3 @min-[560px]/main:flex-row @min-[560px]/main:items-center @min-[560px]/main:justify-between">
              <div>
                <p class="text-sm font-medium text-foreground">{t("policy.danger.title")}</p>
                <p class="mt-0.5 text-2xs leading-4 text-muted-foreground">{t("policy.danger.hint")}</p>
              </div>
              <Button
                type="button"
                size="sm"
                variant="destructive"
                class="shrink-0"
                onClick={() => setConfirmClear(true)}
              >
                {t("policy.action.clear")}
              </Button>
            </div>
          </Show>
        </Disclosure>
      </div>

      <Show when={dirty()}>
        <div class="sticky bottom-0 z-10 -mx-1 mt-4 flex items-center justify-between gap-3 border-t border-border bg-background/95 px-1 py-3 backdrop-blur">
          <span class="text-2xs text-muted-foreground">{t("policy.dirty")}</span>
          <div class="flex shrink-0 items-center gap-2">
            <Button type="button" size="sm" variant="quiet" disabled={saving()} onClick={reset}>
              {t("confirm.cancel")}
            </Button>
            <Button type="button" size="sm" disabled={saving()} aria-busy={saving()} onClick={() => void save()}>
              {saving() ? t("policy.action.saving") : t("policy.action.save")}
            </Button>
          </div>
        </div>
      </Show>

      <ConfirmDialog
        open={confirmClear()}
        title={t("policy.clear.title")}
        description={t("policy.clear.description")}
        confirmLabel={clearing() ? t("policy.action.clearing") : t("policy.action.clear")}
        cancelLabel={t("confirm.cancel")}
        pending={clearing()}
        onConfirm={() => void clear()}
        onCancel={() => setConfirmClear(false)}
      />
    </Show>
  );
}

function Disclosure(props: { title: string; hint: string; children: JSX.Element }) {
  const [open, setOpen] = createSignal(false);
  return (
    <div class="surface-card rounded-lg border border-border bg-card">
      <Button
        type="button"
        variant="quiet"
        class="h-auto w-full items-start justify-between gap-4 whitespace-normal p-4 text-left"
        aria-expanded={open()}
        onClick={() => setOpen((value) => !value)}
      >
        <span>
          <span class="block text-sm font-medium text-foreground">{props.title}</span>
          <span class="mt-0.5 block text-2xs leading-4 text-muted-foreground">{props.hint}</span>
        </span>
        <Icon
          name="chevron-right"
          class={`mt-0.5 size-3.5 shrink-0 transition-transform ${open() ? "rotate-90" : ""}`}
        />
      </Button>
      <Show when={open()}>
        <div class="border-t border-border p-4">{props.children}</div>
      </Show>
    </div>
  );
}
