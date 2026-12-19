import { describe, expect, test } from "bun:test";
import { POLICY_PRESETS, nextRuleId } from "./policy-presets";

function regexOf(presetId: string, field: string): RegExp {
  const preset = POLICY_PRESETS.find((item) => item.id === presetId);
  expect(preset).toBeTruthy();
  const pattern = preset!.rule.when?.[field]?.matches;
  expect(typeof pattern).toBe("string");
  return new RegExp(pattern!);
}

describe("policy presets", () => {
  test("every preset regex compiles and matches intended commands or paths", () => {
    const rmRf = regexOf("preset:deny-rm-rf", "command");
    expect(rmRf.test("rm -rf dist")).toBe(true);
    expect(rmRf.test("rm -fr /tmp/a")).toBe(true);
    expect(rmRf.test("rm foo.txt")).toBe(false);

    const forcePush = regexOf("preset:deny-git-force-push", "command");
    expect(forcePush.test("git push -f origin main")).toBe(true);
    expect(forcePush.test("git push --force origin main")).toBe(true);
    expect(forcePush.test("git push origin main")).toBe(false);

    const gitDestructive = regexOf("preset:ask-git-destructive", "command");
    expect(gitDestructive.test("git reset --hard HEAD~1")).toBe(true);
    expect(gitDestructive.test("git clean -fd")).toBe(true);
    expect(gitDestructive.test("git checkout -- src/app.ts")).toBe(true);
    expect(gitDestructive.test("git checkout -b feat/new")).toBe(false);

    const envEdit = regexOf("preset:ask-env-edit", "filePath");
    expect(envEdit.test(".env")).toBe(true);
    expect(envEdit.test("/repo/.env.local")).toBe(true);
    expect(envEdit.test("/repo/src/env.ts")).toBe(false);

    const gitRead = regexOf("preset:allow-git-read", "command");
    expect(gitRead.test("git status -s")).toBe(true);
    expect(gitRead.test("git diff main")).toBe(true);
    expect(gitRead.test("git push origin main")).toBe(false);

    const tests = regexOf("preset:allow-tests", "command");
    expect(tests.test("bun test packages")).toBe(true);
    expect(tests.test("bun run typecheck")).toBe(true);
    expect(tests.test("cargo check")).toBe(true);
    expect(tests.test("bun run dev")).toBe(false);
  });

  test("nextRuleId avoids existing ids", () => {
    expect(nextRuleId([])).toBe("rule-1");
    expect(nextRuleId(["rule-1", "rule-2"])).toBe("rule-3");
  });
});
