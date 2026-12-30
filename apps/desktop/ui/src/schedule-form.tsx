import { explain } from "./errors";
import { createMemo, createResource, createSignal, For, Show } from "solid-js";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { fieldVariants } from "@/components/ui/field";
import { MiniTabs } from "@/components/ui/mini-tabs";
import { TextField, TextFieldInput, TextFieldLabel } from "@/components/ui/text-field";
import { Icon } from "@/icons";
import { cn } from "@/lib/utils";
import { createSchedule, getJson, scheduleCandidates, updateSchedule, type OptionsResponse, type ScheduleRow } from "./api";
import { t } from "./i18n";
import { settled } from "./resource";
import { ScheduleModelPicker } from "./schedule-model-picker";
import { ScheduleWorkspacePicker } from "./schedule-workspace-picker";
import { ScheduleDateTimeField } from "./schedule-date-time";
import { ScheduleSessionPicker } from "./schedule-session-picker";
import {
  WEEKDAY_ORDER,
  clockText,
  fromLocalInputValue,
  parseClock,
  toLocalInputValue,
  weekdayName,
  weeklyDaysOf,
} from "./schedule-format";
import type { SchedulesController } from "./use-schedules";

type Kind = "daily" | "weekly" | "every" | "at";
type Target = "named" | "new";

export function ScheduleForm(props: {
  controller: SchedulesController;
  workspaces: () => string[];
  source?: ScheduleRow;
  mode: "create" | "edit";
  onCancel: () => void;
  onSaved: () => void;
}) {
  const source = props.source;
  const initialTarget = source?.target.kind === "session" ? "named" : "new";
  const initialSession = source?.target.kind === "session" ? String(source.target.session_id ?? "") : "";
  const initialWorkspace = () => source?.workspace ?? (initialSession ? "" : props.workspaces()[0] ?? "");
  const initialKind = (): Kind => {
    const kind = source?.when.kind;
    return kind === "weekly" || kind === "every" || kind === "at" ? kind : "daily";
  };

  const [name, setName] = createSignal(source?.name ?? "");
  const [prompt, setPrompt] = createSignal(source?.prompt ?? "");
  const [workspace, setWorkspace] = createSignal(initialWorkspace());
  const [kind, setKind] = createSignal<Kind>(initialKind());
  const [time, setTime] = createSignal(
    source?.when.kind === "daily" || source?.when.kind === "weekly"
      ? clockText(source.when.hour, source.when.minute)
      : "09:00",
  );
  const initialWeekdays = () => {
    if (source?.when.kind === "weekly") {
      const days = weeklyDaysOf(source.when);
      if (days.length > 0) return days;
    }
    return [5];
  };
  const [weekdays, setWeekdays] = createSignal<number[]>(initialWeekdays());
  const toggleWeekday = (day: number) => {
    setWeekdays((cur) => {
      const next = cur.includes(day) ? cur.filter((entry) => entry !== day) : [...cur, day];
      return WEEKDAY_ORDER.filter((entry) => next.includes(entry));
    });
  };
  const [minutes, setMinutes] = createSignal(
    source?.when.kind === "every" ? String(Math.round(Number(source.when.everyMs ?? 1_800_000) / 60_000)) : "30",
  );
  const [at, setAt] = createSignal(
    source?.when.kind === "at" ? toLocalInputValue(Number(source.when.at ?? Date.now())) : "",
  );
  const [target, setTarget] = createSignal<Target>(initialTarget);
  const [sessionId, setSessionId] = createSignal(initialSession);
  const [model, setModel] = createSignal(
    source?.model ? `${source.model.providerID}/${source.model.modelID}` : "",
  );
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string>();

  const [options] = createResource(
    () => target() === "new",
    (need) => (need ? getJson<OptionsResponse>("/options").catch(() => ({ models: [], agents: [] })) : { models: [], agents: [] }),
  );
  const models = () => settled(options)?.models ?? [];

  const workspaceOptions = createMemo(() => {
    const values = new Set(props.workspaces());
    if (workspace()) values.add(workspace());
    return [...values].filter(Boolean);
  });
  const [candidates] = createResource(
    () => target() === "named" && workspace() ? workspace() : undefined,
    (workspace) => scheduleCandidates({ workspace }),
  );
  const targetOptions = () => {
    // A resource retains its last result while the next workspace loads.
    const options = candidates.error ? [] : (candidates() ?? []).filter((item) => item.workspace === workspace());
    if (sessionId() === initialSession && initialSession && source?.target_title &&
        !options.some((item) => item.session_id === initialSession)) {
      return [
        { session_id: sessionId(), title: source.target_title, workspace: workspace() },
        ...options,
      ];
    }
    return options;
  };
  const duplicateName = (trimmed: string) => {
    const clash = props.controller.rows().find((row) => row.name === trimmed && row.id !== source?.id);
    if (!clash) return undefined;
    return clash.target_title
      ? t("schedule.panel.err.nameTakenBy", { name: trimmed, session: clash.target_title })
      : t("schedule.panel.err.nameTaken", { name: trimmed });
  };
  const validate = () => {
    const trimmed = name().trim();
    if (!trimmed) return t("schedule.panel.err.nameRequired");
    const taken = duplicateName(trimmed);
    if (taken) return taken;
    if (!prompt().trim()) return t("schedule.panel.err.promptRequired");
    if (!workspace()) return t("automation.err.workspaceRequired");
    if ((kind() === "daily" || kind() === "weekly") && !parseClock(time())) {
      return t("schedule.panel.err.timeInvalid");
    }
    if (kind() === "weekly" && weekdays().length === 0) {
      return t("schedule.panel.err.weekdayRequired");
    }
    if (kind() === "at") {
      const ms = fromLocalInputValue(at());
      if (ms === null) return t("schedule.panel.err.atRequired");
      if (ms <= Date.now()) return t("schedule.panel.err.atPast");
    }
    if (kind() === "every" && Number(minutes()) < 5) return t("schedule.panel.err.minutesInvalid");
    if (target() === "named" && !sessionId()) return t("schedule.panel.err.sessionRequired");
    return undefined;
  };
  const input = () => {
    const out: Record<string, unknown> = {
      name: name().trim(),
      prompt: prompt().trim(),
      workspace: workspace(),
    };
    const clock = parseClock(time());
    if (kind() === "daily") out.daily = clock ? clockText(clock.hour, clock.minute) : time();
    if (kind() === "weekly") {
      const days = weekdays();
      out.weekly = {
        weekday: days[0] ?? 5,
        weekdays: days,
        hour: clock?.hour ?? 0,
        minute: clock?.minute ?? 0,
      };
    }
    if (kind() === "every") out.every_minutes = Number(minutes());
    if (kind() === "at") out.at = fromLocalInputValue(at()) ?? undefined;
    if (target() === "named") {
      out.new_session = false;
      out.session_id = sessionId();
      out.model = null;
    } else {
      out.new_session = true;
      out.model = model() || null;
    }
    return out;
  };
  const submit = async () => {
    const problem = validate();
    if (problem) {
      setError(problem);
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      if (props.mode === "edit" && source) await updateSchedule(source.id, input());
      else await createSchedule(input());
      props.controller.reload();
      props.onSaved();
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      const taken = /^the name (.*) is already taken$/.exec(message);
      setError(taken
        ? duplicateName(name().trim()) ?? t("schedule.panel.err.nameTaken", { name: name().trim() })
        : explain(cause, "error.scheduleSave"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card class="mx-auto w-full max-w-3xl p-5">
      <div class="mb-5 flex items-center justify-between gap-3">
        <h2 class="text-sm font-semibold">
          {props.mode === "edit" ? t("schedule.panel.editing", { name: source?.name ?? "" }) : t("automation.creating")}
        </h2>
        <Button variant="icon" size="icon-xs" aria-label={t("schedule.panel.cancel")} onClick={props.onCancel}>
          <Icon name="x" class="size-3.5" />
        </Button>
      </div>
      <Show when={error()}>
        <div role="alert" class="mb-4 rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {error()}
        </div>
      </Show>

      <div class="grid gap-4 sm:grid-cols-2">
        <TextField class="gap-1.5">
          <TextFieldLabel class="text-xs font-normal text-muted-foreground">{t("schedule.panel.name")}</TextFieldLabel>
          <TextFieldInput
            size="sm"
            class="placeholder:text-faint-foreground"
            value={name()}
            placeholder={t("schedule.panel.namePlaceholder")}
            onInput={(event) => setName(event.currentTarget.value)}
          />
        </TextField>
        <TextField id="automation-workspace" class="gap-1.5">
          <TextFieldLabel class="text-xs font-normal text-muted-foreground">{t("automation.workspace")}</TextFieldLabel>
          <ScheduleWorkspacePicker
            id="automation-workspace"
            value={workspace()}
            workspaces={workspaceOptions()}
            onChange={(value) => {
              setWorkspace(value);
              setSessionId("");
            }}
          />
        </TextField>
      </div>
      <TextField id="automation-prompt" class="mt-4 gap-1.5">
        <TextFieldLabel class="text-xs font-normal text-muted-foreground">{t("schedule.panel.prompt")}</TextFieldLabel>
        <textarea
          id="automation-prompt"
          rows={4}
          class={cn(fieldVariants({ size: "sm" }), "!h-auto min-h-28 resize-y py-2 leading-5 placeholder:text-faint-foreground")}
          value={prompt()}
          placeholder={t("schedule.panel.promptPlaceholder")}
          onInput={(event) => setPrompt(event.currentTarget.value)}
        />
      </TextField>

      <section class="mt-5 border-t border-border pt-4">
        <p class="mb-3 text-2xs font-medium text-muted-foreground">{t("schedule.panel.sectionTiming")}</p>
        <MiniTabs
          kind="radio"
          class="grid grid-cols-4 rounded-lg border border-border p-1"
          label={t("schedule.panel.kind")}
          value={kind()}
          options={[
            { id: "daily", label: t("schedule.panel.daily") },
            { id: "weekly", label: t("schedule.panel.weekly") },
            { id: "every", label: t("schedule.panel.every") },
            { id: "at", label: t("schedule.panel.once") },
          ]}
          onChange={(id) => setKind(id as Kind)}
        />
        <div class="mt-3 grid gap-3 sm:grid-cols-2">
          <Show when={kind() === "daily" || kind() === "weekly"}>
            <TextField class="gap-1.5">
              <TextFieldLabel class="text-xs font-normal text-muted-foreground">{t("schedule.panel.time")}</TextFieldLabel>
              <TextFieldInput
                size="sm"
                class="placeholder:text-faint-foreground"
                value={time()}
                inputMode="numeric"
                spellcheck={false}
                placeholder="09:30"
                onInput={(event) => setTime(event.currentTarget.value)}
              />
            </TextField>
          </Show>
          <Show when={kind() === "every"}>
            <TextField class="gap-1.5">
              <TextFieldLabel class="text-xs font-normal text-muted-foreground">{t("schedule.panel.minutes")}</TextFieldLabel>
              <TextFieldInput
                size="sm"
                type="number"
                min={5}
                step={5}
                value={minutes()}
                onInput={(event) => setMinutes(event.currentTarget.value)}
              />
            </TextField>
          </Show>
          <Show when={kind() === "at"}>
            <TextField class="gap-1.5">
              <TextFieldLabel class="text-xs font-normal text-muted-foreground">{t("schedule.panel.onceAtLabel")}</TextFieldLabel>
              <ScheduleDateTimeField value={at()} onChange={setAt} />
            </TextField>
          </Show>
        </div>
        <Show when={kind() === "weekly"}>
          <div class="mt-3 flex flex-wrap gap-1.5" role="group" aria-label={t("schedule.panel.weekday")}>
            <For each={WEEKDAY_ORDER}>
              {(day) => {
                const selected = () => weekdays().includes(day);
                return (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    aria-pressed={selected()}
                    class={cn(
                      "min-w-12 px-2.5 text-xs font-normal",
                      selected()
                        ? "border-primary/60 bg-primary/12 text-foreground hover:bg-primary/18"
                        : "border-border/70 bg-transparent text-muted-foreground hover:bg-secondary/60 hover:text-foreground",
                    )}
                    onClick={() => toggleWeekday(day)}
                  >
                    {weekdayName(day)}
                  </Button>
                );
              }}
            </For>
          </div>
        </Show>
      </section>

      <section class="mt-5 border-t border-border pt-4">
        <p class="mb-3 text-2xs font-medium text-muted-foreground">{t("schedule.panel.sectionTarget")}</p>
        <MiniTabs
          kind="radio"
          class="grid grid-cols-2 rounded-lg border border-border p-1"
          label={t("schedule.panel.target.session")}
          value={target()}
          options={[
            { id: "new", label: t("schedule.panel.target.newSessionShort") },
            { id: "named", label: t("schedule.panel.target.named") },
          ]}
          onChange={(id) => setTarget(id as Target)}
        />
        <Show when={target() === "new"}>
          <TextField class="mt-3 gap-1.5">
            <TextFieldLabel class="text-xs font-normal text-muted-foreground">{t("schedule.panel.model")}</TextFieldLabel>
            <ScheduleModelPicker value={model()} models={models()} onChange={setModel} />
          </TextField>
        </Show>
        <Show when={target() === "named"}>
          <TextField class="mt-3 gap-1.5">
            <TextFieldLabel class="text-xs font-normal text-muted-foreground">{t("schedule.panel.sessionId")}</TextFieldLabel>
            <ScheduleSessionPicker value={sessionId()} options={targetOptions()} onChange={setSessionId} />
            <Show when={candidates.error}>
              <p class="text-xs text-status-error">{t("automation.err.sessionUnavailable")}</p>
            </Show>
          </TextField>
        </Show>
        <div class="mt-3 rounded-md bg-secondary/40 px-3 py-2 text-2xs leading-4 text-muted-foreground">
          <p>{t("automation.permission.hint")}</p>
          <Button
            type="button"
            variant="quiet"
            size="xs"
            class="mt-1 h-auto p-0 text-2xs"
            onClick={() => (location.hash = "/settings/permission")}
          >
            {t("automation.permission.rules")}
          </Button>
        </div>
      </section>

      <div class="mt-5 flex items-center gap-2 border-t border-border pt-4">
        <Button size="sm" disabled={busy()} onClick={() => void submit()}>
          {props.mode === "edit" ? t("schedule.panel.save") : t("schedule.panel.create")}
        </Button>
        <Button size="sm" variant="quiet" disabled={busy()} onClick={props.onCancel}>
          {t("schedule.panel.cancel")}
        </Button>
      </div>
    </Card>
  );
}
