import { describe, expect, test } from "bun:test";
import { estimateRailTabWidth, partitionRailTabs, type RailTabItem } from "./rail-tabs";

const sample: RailTabItem[] = [
  { id: "changes", label: "改动", icon: "branch", group: "builtin", count: 3 },
  { id: "files", label: "文件", icon: "files", group: "builtin" },
  { id: "background", label: "后台", icon: "activity", group: "builtin", running: 1 },
  { id: "plugin:terminal", label: "终端", icon: "terminal", group: "plugin" },
];

describe("rail tab partitioning", () => {
  test("keeps every tab in the header when the rail is wide enough", () => {
    const { visible, overflow } = partitionRailTabs(sample, "changes", 420);
    expect(visible.map((t) => t.id)).toEqual(["changes", "files", "background", "plugin:terminal"]);
    expect(overflow).toEqual([]);
  });

  test("folds trailing tabs into overflow on a narrow rail", () => {
    const { visible, overflow } = partitionRailTabs(sample, "changes", 280);
    expect(visible.length).toBeGreaterThanOrEqual(2);
    expect(visible.length).toBeLessThan(sample.length);
    expect(visible.length + overflow.length).toBe(sample.length);
    expect(visible[0]!.id).toBe("changes");
  });

  test("promotes an active overflow tab into the visible bar so the reader sees what is open", () => {
    const many: RailTabItem[] = [
      ...sample,
      { id: "plugin:echo", label: "Echo Diagnostics", icon: "plug", group: "plugin" },
      { id: "plugin:notes", label: "Release Notes", icon: "plug", group: "plugin" },
    ];
    const { visible, overflow } = partitionRailTabs(many, "plugin:notes", 300);
    expect(visible.some((t) => t.id === "plugin:notes")).toBe(true);
    expect(overflow.some((t) => t.id === "plugin:notes")).toBe(false);
    expect(visible.length + overflow.length).toBe(many.length);
  });

  test("always keeps at least the active tab visible even on an extreme width", () => {
    const { visible, overflow } = partitionRailTabs(sample, "plugin:terminal", 120);
    expect(visible.map((t) => t.id)).toEqual(["plugin:terminal"]);
    expect(overflow).toHaveLength(sample.length - 1);
  });

  test("weights CJK characters and live running indicators in width estimates", () => {
    const plain = estimateRailTabWidth({ label: "文件" });
    const withRunning = estimateRailTabWidth({ label: "后台", running: 2 });
    const longer = estimateRailTabWidth({ label: "Changes", count: 12 });
    expect(withRunning).toBeGreaterThan(plain);
    expect(longer).toBeGreaterThan(plain);
  });
});
