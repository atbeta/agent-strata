import { createEffect, createSignal, Show } from "solid-js";
import type { OptionsResponse, PromptChoice, SessionView } from "../api";
import { num, t } from "../i18n";
import { sessionContext } from "../prompt-memory";
import { ContextRing, SessionInfo } from "../session-info";
import { Tip } from "../tip";
import { Picker } from "@/components/ui/picker";
import { ProviderIcon } from "../provider-icon";
import { hiddenProviders, modelDisplayName, modelPickerOptions, visibleModels } from "../provider-visibility";
import { agentForComposer, agentInherited } from "../agent-preference";
import { modelForComposer, modelId, readPreferredModel, writePreferredModel } from "../model-preference";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";

function sessionModel(v: SessionView | undefined): string | undefined {
  const turns = v?.turns ?? [];
  for (let i = turns.length - 1; i >= 0; i--) {
    const assistant = turns[i]?.assistant;
    if (!assistant) continue;
    for (let j = assistant.length - 1; j >= 0; j--) {
      if (assistant[j]?.model) return assistant[j]!.model;
    }
  }
  return undefined;
}

/** Replies newest first, one step at a time. The caller stops once it has an agent. */
function* repliesNewestFirst(v: SessionView | undefined): Generator<string | undefined> {
  const turns = v?.turns ?? [];
  for (let i = turns.length - 1; i >= 0; i--) {
    const steps = turns[i]?.assistant;
    if (!steps) continue;
    for (let j = steps.length - 1; j >= 0; j--) yield steps[j]?.agent;
  }
}

function sessionAgent(
  v: SessionView | undefined,
  agents: readonly { name: string; mode?: string }[],
): string | undefined {
  return agentInherited({ sessionAgent: v?.agent, agents, repliesNewestFirst: repliesNewestFirst(v) });
}

function splitModel(id: string): { providerID: string; modelID: string } | undefined {
  const i = id.indexOf("/");
  if (i <= 0) return undefined;
  return { providerID: id.slice(0, i), modelID: id.slice(i + 1) };
}

export function useComposerChoices(args: {
  sessionId: () => string;
  view: () => SessionView | undefined;
  booting: () => boolean;
  options: () => OptionsResponse | undefined;
  branch?: () => string | undefined;
}) {
  const [modelSel, setModelSel] = createSignal("");
  const [detailsOpen, setDetailsOpen] = createSignal(false);
  const [agentSel, setAgentSel] = createSignal("");
  /**
   * The reader moved the picker, and the session has not caught up yet.
   *
   * An agent belongs to its conversation, so the picker follows the session
   * until the reader says otherwise — and follows it again once the session
   * carries the agent they picked.
   */
  const [agentTouched, setAgentTouched] = createSignal(false);
  const [variantSel, setVariantSel] = createSignal("");
  const [modelTouched, setModelTouched] = createSignal(false);

  const allModels = () => args.options()?.models ?? [];
  const shownModels = () => visibleModels(allModels());
  const readyView = (id: string) => {
    const view = args.view();
    return view?.session_id === id && !args.booting() ? view : undefined;
  };

  const resolveModel = (view: SessionView | undefined, touched: boolean) =>
    modelForComposer({
      touched,
      ready: !!view,
      inherited: sessionModel(view),
      models: shownModels(),
      remembered: readPreferredModel(),
    });

  const resolveAgent = (view: SessionView | undefined, touched: boolean) => {
    const agents = args.options()?.agents ?? [];
    const inherited = view ? sessionAgent(view, agents) : undefined;
    const next = agentForComposer({ touched, ready: !!view, inherited, agents });
    return { next, inherited };
  };

  createEffect(() => {
    const { next, inherited } = resolveAgent(readyView(args.sessionId()), agentTouched());
    if (next !== undefined) setAgentSel(next);
    // Follow the session again once it has acknowledged the reader's pick.
    else if (agentTouched() && inherited === agentSel()) setAgentTouched(false);
  });

  createEffect(() => {
    const next = resolveModel(readyView(args.sessionId()), modelTouched());
    if (next !== undefined) setModelSel(next);
  });

  function resetChoices(id: string) {
    setVariantSel("");
    setModelTouched(false);
    setAgentTouched(false);
    // The effects may already have resolved a warm session before reset runs.
    // Resolve it here too. Only a cold switch should clear the old choices.
    const view = readyView(id);
    setModelSel(resolveModel(view, false) ?? "");
    setAgentSel(resolveAgent(view, false).next ?? "");
  }

  function chooseAgent(value: string) {
    setAgentSel(value);
    setAgentTouched(true);
  }

  // A hidden provider still owns any session that already uses its model.
  const selectedModel = () => allModels().find((model) => modelId(model) === modelSel());
  const shownModel = () => {
    const chosen = selectedModel();
    if (chosen) return modelDisplayName(chosen);
    return splitModel(modelSel())?.modelID || modelSel();
  };
  // empty model means "server default"; still offer that leading model's efforts
  const effortModel = () =>
    modelSel() ? selectedModel() : shownModels().find((m) => (m.variants?.length ?? 0) > 0);
  const currentVariant = () => {
    const variant = variantSel();
    return variant && effortModel()?.variants?.includes(variant) ? variant : undefined;
  };
  const modelOptions = () =>
    modelPickerOptions(allModels(), modelSel(), hiddenProviders(), {
      hidden: t("picker.hiddenProvider"),
      unavailable: t("picker.unavailable"),
    });

  const currentChoice = (): PromptChoice => {
    const variant = currentVariant();
    const source = variant ? effortModel() : selectedModel();
    const model = source
      ? { providerID: source.providerID, modelID: source.modelID }
      : splitModel(modelSel());
    return { model, agent: agentSel() || undefined, variant };
  };

  const context = () => sessionContext(args.view()?.turns ?? [], selectedModel()?.context, args.view()?.backend);
  const contextLabel = (total: number, percent: number | null) =>
    percent == null
      ? t("context.none", { n: num(total) })
      : t("context.percent", { percent, n: num(total) });

  /**
   * The composer toolbar's pickers and details popover. They are functions
   * because the toolbar instantiates agent and effort twice — once inline and
   * once inside the compact popover — and one element cannot be both.
   */
  const contextSlot = () => (
    <Popover
      open={detailsOpen()}
      onOpenChange={setDetailsOpen}
      gutter={8}
      placement="top-start"
    >
      <Tip
        label={contextLabel(context()?.total ?? 0, context()?.percent ?? null)}
        disabled={detailsOpen()}
      >
        <PopoverTrigger
          variant="icon"
          size="icon-sm"
          class="shrink-0"
          aria-label={t("composer.details")}
        >
          <ContextRing percent={context()?.percent ?? null} />
        </PopoverTrigger>
      </Tip>
      <PopoverContent aria-label={t("info.session")}>
        <Show when={args.view()}>
          {(v) => (
            <SessionInfo
              id={args.sessionId()}
              totals={v().totals}
              context={context()}
              turns={v().turns}
              model={shownModel()}
              modelId={modelSel()}
              backend={v().backend}
              status={v().status}
              busy={v().busy}
              needsInput={v().pending_permissions.length > 0 || v().pending_questions.length > 0}
              retry={v().retry}
              compacting={v().compacting}
              sessionError={v().session_error}
              workspace={v().workspace}
              branch={args.branch?.()}
            />
          )}
        </Show>
      </PopoverContent>
    </Popover>
  );
  const modelAvailable = () =>
    allModels().length > 0 && (Boolean(modelSel()) || !args.booting());
  const modelSlot = () => (
    <Picker
      showValueInTip
      label={t("picker.model")}
      value={modelSel()}
      options={modelOptions()}
      icon={
        <Show when={splitModel(modelSel())}>
          {(m) => <ProviderIcon provider={m().providerID} />}
        </Show>
      }
      // Pseudo groups ("Hidden", "Unavailable") get no mark — only real providers do.
      groupIcon={(group) =>
        allModels().some((m) => m.providerID === group) ? (
          <ProviderIcon provider={group} />
        ) : undefined
      }
      class="composer-model max-w-64"
      contentClass="min-w-64 max-w-80"
      onChange={(value) => {
        setModelTouched(true);
        setModelSel(value);
        setVariantSel("");
        writePreferredModel(value);
      }}
    />
  );
  const effortSlot = () => (
    <Picker
      showValueInTip
      label={t("picker.effort")}
      capitalize
      emptyOption={t("picker.default")}
      placeholder={t("picker.default")}
      value={currentVariant() ?? ""}
      options={(effortModel()?.variants ?? []).map((name) => ({ value: name, label: name }))}
      onChange={setVariantSel}
      class="max-w-24"
    />
  );
  const agentSlot = () => (
    <Picker
      showValueInTip
      label={t("picker.agent")}
      capitalize
      value={agentSel()}
      options={(args.options()?.agents ?? []).map((a) => ({ value: a.name, label: a.name }))}
      onChange={chooseAgent}
      class="max-w-24"
    />
  );

  return {
    resetChoices,
    chooseAgent,
    contextSlot,
    modelAvailable,
    modelSlot,
    effortSlot,
    agentSlot,
    agentSel,
    setAgentSel,
    context,
    modelSel,
    choice: currentChoice,
    optionsAgents: () => args.options()?.agents.length ?? 0,
    effortVariants: () => effortModel()?.variants?.length ?? 0,
  };
}
