import type { Name } from "./icons";

export type RailTabItem = {
  id: string;
  label: string;
  icon: Name;
  group: "builtin" | "plugin";
  count?: number;
  running?: number;
};

/**
 * Rough pixel width of one header tab (`px-2.5` + 14px icon + gap + text + badge).
 *
 * Measured conservatively so a narrow rail folds the trailing tab into the
 * overflow menu slightly before the text would clip, instead of waiting for a
 * DOM ResizeObserver feedback loop inside the tablist.
 */
export function estimateRailTabWidth(item: Pick<RailTabItem, "label" | "count" | "running">): number {
  let labelPx = 0;
  for (const ch of item.label) {
    // CJK / full-width glyphs sit around 12px at text-xs; Latin around 7px.
    labelPx += ch.charCodeAt(0) > 0x2e7f ? 12 : 7;
  }
  const badgeNum = item.running && item.running > 0 ? item.running : item.count && item.count > 0 ? item.count : 0;
  const badgePx =
    badgeNum > 0
      ? String(badgeNum).length * 7 + (item.running && item.running > 0 ? 14 : 6)
      : 0;
  // 20px padding + 14px icon + 6px gap + 4px breathing room.
  return Math.ceil(44 + labelPx + badgePx);
}

/** Right-side close button (28px) + bar horizontal padding + gap. */
const CLOSE_RESERVE_PX = 42;
/** Overflow "more" trigger (28px) + gap. */
const OVERFLOW_RESERVE_PX = 34;

/**
 * Split rail tabs into the ones shown directly in the single-row `h-9` header
 * and the ones folded into the overflow menu.
 *
 * The active tab is always promoted into `visible` so the reader never loses
 * sight of which panel is open on a narrow rail or with many plugins installed.
 */
export function partitionRailTabs<T extends RailTabItem>(
  items: readonly T[],
  activeId: string,
  railWidth: number,
): { visible: T[]; overflow: T[] } {
  if (items.length === 0) return { visible: [], overflow: [] };

  const widths = items.map((item) => estimateRailTabWidth(item));
  const totalWidth = widths.reduce((sum, w) => sum + w, 0);
  const fullBudget = Math.max(0, railWidth - CLOSE_RESERVE_PX);

  // Everything fits directly in the header — no overflow trigger needed.
  if (totalWidth <= fullBudget) {
    return { visible: [...items], overflow: [] };
  }

  const budget = Math.max(0, fullBudget - OVERFLOW_RESERVE_PX);
  const picked: number[] = [];
  let used = 0;
  for (let i = 0; i < items.length; i++) {
    const w = widths[i]!;
    if (picked.length === 0 || used + w <= budget) {
      picked.push(i);
      used += w;
    } else {
      break;
    }
  }

  const activeIndex = items.findIndex((item) => item.id === activeId);
  if (activeIndex >= 0 && !picked.includes(activeIndex)) {
    const activeWidth = widths[activeIndex]!;
    // Drop trailing non-active tabs until the active tab fits (or only it remains).
    while (picked.length > 0 && used + activeWidth > budget) {
      const removed = picked.pop()!;
      used -= widths[removed]!;
    }
    picked.push(activeIndex);
    picked.sort((a, b) => a - b);
  }

  const pickedSet = new Set(picked);
  const visible = items.filter((_, i) => pickedSet.has(i));
  const overflow = items.filter((_, i) => !pickedSet.has(i));
  return { visible, overflow };
}
