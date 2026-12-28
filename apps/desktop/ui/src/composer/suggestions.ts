import { createEffect, createSignal, onCleanup } from "solid-js";
import { findFiles, type CommandInfo } from "../api";
import { matchCommands, type Trigger } from "../composer-input";
import type { MenuItem } from "../composer-menu";
import { t } from "../i18n";

/** The controller owns the caret and editing. This hook only supplies suggestion rows. */
export function useComposerSuggestions(args: {
  trigger: () => Trigger | undefined;
  commands: () => CommandInfo[] | undefined;
  sessionId: () => string;
  opencode: () => boolean;
}) {
  const { trigger } = args;
  // A new trigger owns a new lookup, even if its text matches the last one.
  const [menuList, setMenuList] = createSignal<{ trigger: Trigger; sessionId?: string; items: MenuItem[] }>();
  const [menuActive, setMenuActive] = createSignal(0);

  const currentList = () => {
    const list = menuList();
    if (!list || list.trigger !== trigger()) return undefined;
    if (list.trigger.kind === "file" && list.sessionId !== args.sessionId()) return undefined;
    return list.items;
  };
  const menuItems = () => currentList() ?? [];
  const filePending = () => {
    const tr = trigger();
    return tr?.kind === "file" && !!tr.query && !currentList();
  };
  const menuHint = () => {
    const tr = trigger();
    return tr?.kind === "file" && (!tr.query || !currentList()) ? t("composer.menu.search_files") : undefined;
  };

  createEffect(() => {
    const tr = trigger();
    if (!tr || tr.kind !== "command") return;
    const list = matchCommands(args.commands() ?? [], tr.query).slice(0, 50);
    setMenuList({
      trigger: tr,
      items: list.map((c) => ({
        key: c.name,
        value: c.name,
        label: `/${c.name}`,
        detail: c.description,
        badge:
          c.source === "mcp"
            ? t("composer.menu.source.mcp")
            : c.source === "skill"
              ? t("composer.menu.source.skill")
              : undefined,
      })),
    });
    setMenuActive(0);
  });

  createEffect(() => {
    const tr = trigger();
    if (tr?.kind !== "file" || !tr.query || !args.opencode()) return;
    const sessionId = args.sessionId();
    const ctl = new AbortController();
    const timer = setTimeout(() => {
      void findFiles(sessionId, tr.query, ctl.signal)
        .then((paths) => {
          if (ctl.signal.aborted) return;
          setMenuList({
            trigger: tr,
            sessionId,
            items: (paths ?? []).map((p) => {
              const cut = p.lastIndexOf("/");
              return { key: p, value: p, label: p.slice(cut + 1), detail: cut > 0 ? p.slice(0, cut) : undefined };
            }),
          });
          setMenuActive(0);
        })
        .catch(() => {
          if (!ctl.signal.aborted) setMenuList({ trigger: tr, sessionId, items: [] });
        });
    }, 120);
    onCleanup(() => {
      clearTimeout(timer);
      ctl.abort();
    });
  });

  /** The row Enter would use. A menu still catching up to the query falls back to the first match. */
  const commandHighlight = () => {
    const tr = trigger();
    if (tr?.kind !== "command") return undefined;
    const list = currentList();
    if (list) return list[menuActive()]?.value;
    return matchCommands(args.commands() ?? [], tr.query)[0]?.name;
  };

  return { menuItems, menuHint, filePending, menuActive, setMenuActive, commandHighlight };
}
