import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { setLocale } from "./i18n";
import {
  pluginDisplayDescription,
  pluginDisplayName,
  pluginDisplaySummary,
  pluginSettingDescription,
  pluginSettingTitle,
} from "./plugin-display";

describe("plugin display names", () => {
  beforeEach(() => {
    setLocale("zh");
  });

  afterEach(() => {
    setLocale("zh");
  });

  test("localizes builtin names and descriptions", () => {
    expect(pluginDisplayName("worktree", "Isolated worktrees")).toBe("独立工作树");
    expect(pluginDisplaySummary("worktree")).toContain("Git 工作树");
    expect(pluginDisplayDescription("worktree")).toContain("新会话");
    expect(pluginDisplayName("browser", "Browser")).toBe("Chrome 浏览器");
    expect(pluginDisplayName("dev", "Long-running commands")).toBe("后台进程");
    expect(pluginDisplayName("schedule", "Scheduled prompts")).toBe("定时任务");
    expect(pluginDisplayName("sessions", "Session management")).toBe("会话管理");
    expect(pluginDisplayName("background", "Custom background")).toBe("自定义背景");
    expect(pluginDisplayName("terminal", "Interactive terminals")).toBe("交互终端");
    expect(pluginDisplayDescription("terminal")).toContain("重新连接");
    expect(pluginSettingTitle("background", "fit", "Image fit")).toBe("填充方式");
    expect(pluginDisplayDescription("browser")).toContain("Chrome 扩展");
    expect(pluginDisplayDescription("schedule")).toContain("发送消息");
    expect(pluginDisplayDescription("sessions")).toContain("独立会话");
    expect(pluginDisplaySummary("sessions")).toContain("发送消息");
    expect(pluginSettingDescription("sessions", "contactScope", "")).toContain("sessions_send 权限规则");
    expect(pluginSettingDescription("sessions", "scope", "Read scope")).toContain("创建也限定在当前工作区");
    expect(pluginSettingTitle("sessions", "scope", "Read scope")).toBe("操作范围");
    setLocale("en");
    expect(pluginDisplayName("browser", "Browser")).toBe("Chrome browser");
    expect(pluginDisplayName("dev", "Long-running commands")).toBe("Background Processes");
    expect(pluginDisplayName("schedule", "Scheduled prompts")).toBe("Scheduled Tasks");
    expect(pluginDisplayName("sessions", "Session management")).toBe("Session Management");
    expect(pluginDisplayName("terminal", "Interactive terminals")).toBe("Interactive Terminals");
    expect(pluginDisplayDescription("terminal")).toContain("reconnect");
    expect(pluginSettingDescription("sessions", "scope", "Read scope")).toContain("creating also stays in the caller");
    expect(pluginSettingTitle("sessions", "scope", "Read scope")).toBe("Operation scope");
    expect(pluginSettingDescription("sessions", "contactScope", "")).toContain("sessions_send permission policy");
  });

  test("keeps an unknown plugin's manifest text", () => {
    expect(pluginDisplayName("other", "Other plugin")).toBe("Other plugin");
    expect(pluginDisplayDescription("other", "Manifest description")).toBe("Manifest description");
    expect(pluginDisplaySummary("other", "Manifest summary")).toBe("Manifest summary");
    expect(pluginSettingDescription("other", "scope", "Manifest setting")).toBe("Manifest setting");
  });

});
