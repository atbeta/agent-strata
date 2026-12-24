import type { MessageKey } from "./i18n";
import type { Name } from "./icons";

/** Built-in goals the popover can start without a draft step. */
export const GOAL_PRESETS: readonly { id: string; icon: Name; label: MessageKey; detail: MessageKey; text: MessageKey }[] = [
  { id: "checks", icon: "check", label: "goal.quick.checks", detail: "goal.quick.checks.detail", text: "goal.quick.checks.text" },
  { id: "finish", icon: "list", label: "goal.quick.finish", detail: "goal.quick.finish.detail", text: "goal.quick.finish.text" },
  { id: "review", icon: "search", label: "goal.quick.review", detail: "goal.quick.review.detail", text: "goal.quick.review.text" },
  { id: "tests", icon: "shield-check", label: "goal.quick.tests", detail: "goal.quick.tests.detail", text: "goal.quick.tests.text" },
];
