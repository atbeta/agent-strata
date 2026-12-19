import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * `i18n` stamps `document.documentElement.lang` while its module is evaluated,
 * and the test runtime has no DOM. Standing up the single property it touches
 * is all that takes; every locale-dependent case below then names its language
 * instead of inheriting whatever happens to be stored.
 */
const globals = globalThis as { document?: Document };
globals.document ??= { documentElement: {} } as Document;

const { locale, setLocale } = await import("./i18n");
const {
  assistantMetrics,
  assistantNotice,
  classifyReplyError,
  diffStat,
  fmtElapsed,
  fmtLatency,
  goalMetReply,
  rowLatency,
  thinkingDuration,
  hasMessageContent,
  isInteractiveTool,
  isInterruptedStop,
  isStoppedStop,
  isLengthStop,
  messageText,
  splitRelayedPrompt,
  splitScheduledPrompt,
  userMessageText,
  permissionLabel,
  permissionReason,
  permissionVerdict,
  questionAnswers,
  replyInterrupted,
  waitingOnChild,
  interruptionNotice,
  silentEmptyReply,
  statusLabel,
  toolStatusLabel,
  thinkingPreview,
  todoItems,
  toolHeadline,
  toolIcon,
  toolKind,
  toolRunSummary,
  terminalResult,
} = await import("./transcript-format");

/** Run `body` in `lang`, then hand the window back the language it had. */
function withLocale(lang: "zh" | "en", body: () => void): void {
  const previous = locale();
  setLocale(lang);
  try {
    body();
  } finally {
    setLocale(previous);
  }
}

describe("finished tool runs", () => {
  test("counts paths per action and keeps first-use order", () => {
    const calls = [
      { tool: "grep", input: {} },
      { tool: "Read", input: { filePath: "a/index.ts" } },
      { tool: "read", input: { file_path: "a/index.ts" } },
      { tool: "glob", input: {} },
      { tool: "view", input: { path: "b/index.ts" } },
      { tool: "write", input: { file: "a/index.ts" } },
      { tool: "edit", input: { filePath: "a/index.ts" } },
    ];
    withLocale("zh", () => expect(toolRunSummary(calls)).toBe("搜索 2 次 · 读取 2 个文件 · 编辑 1 个文件"));
    withLocale("en", () => expect(toolRunSummary(calls)).toBe("2 searches · Read 2 files · Edited 1 file"));
  });

  test("counts repeated commands but never guesses a file or command for other actions", () => {
    const other = [
      { tool: "terminal_read", input: {} },
      { tool: "dev_logs", input: {} },
      { tool: "apply_patch", input: { patchText: "..." } },
      { tool: "custom", input: {} },
    ];
    const shell = { tool: "bash", input: { command: "bun test" } };
    withLocale("en", () => {
      expect(toolRunSummary(other)).toBe("4 tool calls");
      expect(toolRunSummary([shell, shell, ...other])).toBe("Ran 2 commands · 4 other calls");
    });
  });
});

describe("tool headlines", () => {
  test("bash uses the first command line", () => {
    withLocale("en", () => {
      expect(toolKind("bash")).toBe("shell");
      expect(toolHeadline({ tool: "bash", input: { command: "bun test\n--watch" } })).toEqual({
        kind: "shell",
        verb: "Bash",
        title: "bun test …",
      });
    });
  });

  test("a Code Mode script is not labelled as a Bash command", () => {
    withLocale("en", () => {
      expect(toolHeadline({ tool: "execute", input: { code: "const a = 1;\nreturn a" } })).toEqual({
        kind: "shell",
        verb: "Script",
        title: "const a = 1; …",
      });
    });
    withLocale("zh", () => {
      expect(toolHeadline({ tool: "execute", input: { code: "x" } }).verb).toBe("脚本");
    });
  });

  test("read and edit prefer a path", () => {
    withLocale("en", () => {
      expect(toolHeadline({ tool: "read", input: { filePath: "apps/desktop/ui/src/session-detail.tsx" } }).title).toBe(
        "apps/desktop/ui/src/session-detail.tsx",
      );
      expect(toolHeadline({ tool: "write", input: { path: "theme.css" } }).verb).toBe("Write");
    });
  });

  test("search keeps the pattern and directory", () => {
    withLocale("en", () => {
      expect(toolHeadline({ tool: "grep", input: { pattern: "tool.call", path: "packages" } }).title).toBe(
        "tool.call in packages",
      );
    });
  });

  test("plan uses the first todo", () => {
    withLocale("en", () => {
      expect(
        toolHeadline({
          tool: "todowrite",
          input: { todos: [{ content: "Style thinking", status: "completed" }] },
        }).title,
      ).toBe("Style thinking");
    });
    expect(todoItems({ todos: [{ content: "Style thinking", status: "completed" }, { nope: true }] })).toEqual([
      { content: "Style thinking", status: "completed" },
    ]);
  });

  test("a plan with no todo content counts its items", () => {
    withLocale("en", () => {
      expect(toolHeadline({ tool: "todowrite", input: { todos: [{ status: "pending" }] } }).title).toBe("1 item");
      expect(toolHeadline({ tool: "todowrite", input: { todos: [{}, {}, {}] } }).title).toBe("3 items");
    });
    withLocale("zh", () => {
      expect(toolHeadline({ tool: "todowrite", input: { todos: [{}, {}, {}] } })).toEqual({
        kind: "todo",
        verb: "计划",
        title: "3 项",
      });
    });
  });

  test("a task tool is its own kind and names the child", () => {
    expect(toolKind("task")).toBe("task");
    expect(toolKind("Task")).toBe("task");
    withLocale("en", () => {
      expect(
        toolHeadline({
          tool: "task",
          input: { description: "look up the plan", subagent_type: "explore", agent: "general" },
        }),
      ).toEqual({
        kind: "task",
        verb: "Subagent",
        title: "look up the plan",
      });
      expect(toolHeadline({ tool: "task", input: { subagent_type: "explore", agent: "general" } }).title).toBe(
        "explore",
      );
      expect(toolHeadline({ tool: "Task", input: { agent: "general" } }).title).toBe("general");
      expect(toolHeadline({ tool: "task", input: {} }).title).toBe("task");
    });
    withLocale("zh", () => {
      expect(toolHeadline({ tool: "task", input: { description: "查计划" } })).toEqual({
        kind: "task",
        verb: "子会话",
        title: "查计划",
      });
    });
  });

  test("a dev tool reads as the shell work it is, named by its own name", () => {
    // `Dev_start` was the fallback — a capitalised tool name with the
    // underscore still in it. The family renders like the terminal it runs in
    // (the shell kind gets the `$ command` well). The verb is the tool's own
    // name in every locale, the way the terminal family below is: a translated
    // verb named nothing, and the reader could not tell which tool ran.
    withLocale("en", () => {
      expect(toolHeadline({ tool: "dev_start", input: { command: "pnpm dev --port 3000" } })).toEqual({
        kind: "shell",
        verb: "Dev start",
        title: "pnpm dev --port 3000",
      });
      expect(toolHeadline({ tool: "dev_logs", input: { process_id: "dev_01" } })).toEqual({
        kind: "shell",
        verb: "Dev logs",
        title: "dev_01",
      });
      expect(toolHeadline({ tool: "dev_stop", input: { process_id: "dev_01" } }).verb).toBe("Dev stop");
      expect(toolHeadline({ tool: "dev_list", input: {} })).toEqual({
        kind: "shell",
        verb: "Dev list",
        title: "",
      });
    });
    withLocale("zh", () => {
      expect(toolHeadline({ tool: "dev_start", input: { command: "pnpm dev" } }).verb).toBe("Dev start");
    });
  });

  test("a plugin terminal tool reads as the terminal action it is", () => {
    // `Bash terminal_write` was the fallback — a shell-kind plugin tool with
    // no `command` fell through to the generic shell row and titled itself
    // with the raw tool name. The verb is the tool's own name in every
    // locale, and `write` shows the keystrokes the way a terminal does.
    withLocale("en", () => {
      expect(
        toolHeadline({ tool: "terminal_write", input: { terminal_id: "t", data: "ls -la", submit: true } }),
      ).toEqual({ kind: "shell", verb: "Terminal write", title: "ls -la" });
      expect(toolHeadline({ tool: "terminal_write", input: { data: "\u0003" } }).title).toBe("^C");
      expect(toolHeadline({ tool: "terminal_write", input: { data: "", submit: true } }).title).toBe("\u23ce");
      expect(toolHeadline({ tool: "terminal_read", input: { terminal_id: "t" } })).toEqual({
        kind: "shell",
        verb: "Terminal read",
        title: "",
      });
      expect(toolHeadline({ tool: "terminal_signal", input: { signal: "SIGINT" } }).title).toBe("SIGINT");
      expect(toolHeadline({ tool: "terminal_create", input: { command: "zsh" } }).verb).toBe("Terminal create");
      expect(toolHeadline({ tool: "terminal_list", input: {} }).verb).toBe("Terminal list");
      expect(toolHeadline({ tool: "terminal_close", input: {} }).verb).toBe("Terminal close");
      expect(toolIcon("terminal_write")).toBe("terminal");
      // The builtin shell tools keep their `Bash` row — `exec` with no
      // command still titles itself, unchanged.
      expect(toolHeadline({ tool: "exec", input: {} })).toEqual({
        kind: "shell",
        verb: "Bash",
        title: "exec",
      });
    });
    withLocale("zh", () => {
      // The verb comes from the tool name, so it reads the same either way.
      expect(toolHeadline({ tool: "terminal_write", input: { data: "ls" } }).verb).toBe("Terminal write");
      expect(toolHeadline({ tool: "terminal_read", input: {} }).verb).toBe("Terminal read");
      expect(toolHeadline({ tool: "terminal_signal", input: { signal: "SIGINT" } }).verb).toBe("Terminal signal");
    });
  });

  test("a terminal tool result unwraps the JSON envelope to the PTY text", () => {
    // Every plugin-terminal call answers `{ output, next_offset, … }`; the
    // well wants the text inside, not the wrapper. Errors and the metadata-
    // only calls keep the raw rendering.
    const read = terminalResult({
      tool: "terminal_read",
      input: { terminal_id: "t" },
      output: JSON.stringify({ terminal: { id: "t" }, output: "hello\n", next_offset: 6 }),
    });
    expect(read?.output).toBe("hello\n");
    expect(read?.typed).toBeUndefined();

    const write = terminalResult({
      tool: "terminal_write",
      input: { terminal_id: "t", data: "ls", submit: true },
      output: JSON.stringify({ written: 3, output: "ls\r\nfile\r\n" }),
    });
    expect(write?.typed).toBe("ls");
    expect(write?.output).toBe("ls\r\nfile\r\n");

    expect(
      terminalResult({
        tool: "terminal_write",
        input: { data: "", submit: true },
        output: JSON.stringify({ written: 0, output: "" }),
      })?.typed,
    ).toBe("⏎");

    // Not the envelope: a plain error, a metadata-only tool, a builtin call.
    expect(terminalResult({ tool: "terminal_read", input: {}, output: "terminal not found" })).toBeUndefined();
    expect(
      terminalResult({ tool: "terminal_list", input: {}, output: JSON.stringify({ terminals: [] }) }),
    ).toBeUndefined();
    expect(terminalResult({ tool: "bash", input: { command: "ls" }, output: "{}" })).toBeUndefined();
  });

  test("a question tool reads as a question and titles from its first entry", () => {
    withLocale("en", () => {
      expect(
        toolHeadline({
          tool: "question",
          input: { questions: [{ header: "Pick a style", question: "Which layout should the pane use?" }] },
        }),
      ).toEqual({ kind: "generic", verb: "Question", title: "Pick a style" });
      // No header falls back to the question itself; no usable text leaves "".
      expect(
        toolHeadline({ tool: "Question", input: { questions: [{ question: "Which layout?" }] } }).title,
      ).toBe("Which layout?");
      expect(toolHeadline({ tool: "question", input: { questions: [] } }).title).toBe("");
      expect(toolHeadline({ tool: "question", input: {} }).title).toBe("");
    });
    withLocale("zh", () => {
      expect(toolHeadline({ tool: "question", input: { questions: [{ header: "选样式" }] } })).toEqual({
        kind: "generic",
        verb: "提问",
        title: "选样式",
      });
    });
  });

  test("an AskUserQuestion tool reads as a question too", () => {
    withLocale("en", () => {
      expect(
        toolHeadline({
          tool: "AskUserQuestion",
          input: { questions: [{ header: "Pick", question: "Which?" }] },
        }),
      ).toEqual({ kind: "generic", verb: "Question", title: "Pick" });
    });
  });

  test("an unrecognised tool reads its name as words in both languages", () => {
    // The fallback is the backend's identifier with the same leading capital
    // the named verbs carry, and its separators read as spaces — `Browser_use`
    // next to `Bash` looked like an identifier that escaped, not a label.
    withLocale("en", () => {
      expect(toolHeadline({ tool: "browser_use", input: {} }).verb).toBe("Browser use");
      expect(toolHeadline({ tool: "schedule__view-all", input: {} }).verb).toBe("Schedule view all");
      expect(toolHeadline({ tool: "Foo", input: {} }).verb).toBe("Foo");
    });
    withLocale("zh", () => {
      expect(toolHeadline({ tool: "browser_use", input: {} }).verb).toBe("Browser use");
    });
  });

  test("a multi-line command says more follows instead of stopping mid-quote", () => {
    withLocale("en", () => {
      expect(toolHeadline({ tool: "bash", input: { command: 'node -e "\nconsole.log(1)\n"' } }).title).toBe(
        'node -e "…"',
      );
      expect(toolHeadline({ tool: "bash", input: { command: "python3 -c '\nprint(1)\n'" } }).title).toBe(
        "python3 -c '…'",
      );
      expect(toolHeadline({ tool: "bash", input: { command: "cd app &&\nbun test" } }).title).toBe("cd app && …");
      // A balanced first line or a single line is left as it is.
      expect(toolHeadline({ tool: "bash", input: { command: 'echo "a"' } }).title).toBe('echo "a"');
      expect(toolHeadline({ tool: "bash", input: { command: 'echo \\" &&\nls' } }).title).toBe('echo \\" && …');
    });
  });
});

describe("questionAnswers", () => {
  test("parses the answered-question output into question → choices", () => {
    expect(
      questionAnswers({
        tool: "question",
        input: {
          questions: [
            {
              header: "拉取",
              question: "本地有未提交改动，拉取最新代码前如何处理？",
              options: [
                { label: "stash 后 pull 再 pop（推荐）", description: "保留改动" },
                { label: "放弃改动" },
              ],
            },
          ],
        },
        output: `User has answered your questions: "本地有未提交改动，拉取最新代码前如何处理？"="stash 后 pull 再 pop（推荐）". You can now continue with the user's answers in mind.`,
      }),
    ).toEqual([
      {
        header: "拉取",
        question: "本地有未提交改动，拉取最新代码前如何处理？",
        choices: [
          { label: "stash 后 pull 再 pop（推荐）", description: "保留改动", custom: false },
        ],
      },
    ]);
  });

  test("parses upstream's multi-question string, marking unanswered and custom answers", () => {
    expect(
      questionAnswers({
        tool: "question",
        input: {
          questions: [
            { question: "What should happen?", options: [{ label: "Build" }, { label: "Test" }] },
            { question: "Which environment?", options: [{ label: "Dev" }, { label: "Prod" }] },
            { question: "Anything else?", options: [{ label: "Nothing" }] },
            { question: "Notes?", options: [{ label: "None" }] },
          ],
        },
        output: `User has answered your questions: "What should happen?"="Build", "Which environment?"="Dev", "Anything else?"="Unanswered", "Notes?"="Ship it Friday". You can now continue with the user's answers in mind.`,
      }),
    ).toEqual([
      { question: "What should happen?", choices: [{ label: "Build", custom: false }] },
      { question: "Which environment?", choices: [{ label: "Dev", custom: false }] },
      { question: "Anything else?", choices: [] },
      { question: "Notes?", choices: [{ label: "Ship it Friday", custom: true }] },
    ]);
  });

  test("a multi-select answer splits on the join separator only when every piece is a label", () => {
    expect(
      questionAnswers({
        tool: "question",
        input: {
          questions: [
            { question: "Pick letters", options: [{ label: "A" }, { label: "B" }, { label: "C" }] },
            { question: "Pick words", options: [{ label: "Yes" }, { label: "No" }] },
          ],
        },
        output: `User has answered your questions: "Pick letters"="A, B", "Pick words"="Foo, bar". You can now continue with the user's answers in mind.`,
      }),
    ).toEqual([
      {
        question: "Pick letters",
        choices: [
          { label: "A", custom: false },
          { label: "B", custom: false },
        ],
      },
      { question: "Pick words", choices: [{ label: "Foo, bar", custom: true }] },
    ]);
  });

  test("question texts containing quotes still parse", () => {
    expect(
      questionAnswers({
        tool: "question",
        input: { questions: [{ question: 'Say "hi", "bye"?' }] },
        output: `User has answered your questions: "Say "hi", "bye"?"="Absolutely". You can now continue with the user's answers in mind.`,
      }),
    ).toEqual([{ question: 'Say "hi", "bye"?', choices: [{ label: "Absolutely", custom: true }] }]);
  });

  test("other interactive tool names parse; anything else returns undefined", () => {
    const output = `User has answered your questions: "Which?"="A". You can now continue with the user's answers in mind.`;
    const input = { questions: [{ question: "Which?", options: [{ label: "A" }] }] };
    expect(questionAnswers({ tool: "AskUserQuestion", input, output })).toEqual([
      { question: "Which?", choices: [{ label: "A", custom: false }] },
    ]);
    expect(questionAnswers({ tool: "ask_user_question", input, output })).toEqual([
      { question: "Which?", choices: [{ label: "A", custom: false }] },
    ]);
    expect(questionAnswers({ tool: "bash", input, output })).toBeUndefined();
    expect(questionAnswers({ tool: "question", input, output: "The user dismissed this question" })).toBeUndefined();
    expect(questionAnswers({ tool: "question", input: {}, output })).toBeUndefined();
    expect(questionAnswers({ tool: "question", input: { questions: [] }, output })).toBeUndefined();
    expect(questionAnswers({ tool: "question", input: { questions: [{ header: "x" }] }, output })).toBeUndefined();
    expect(questionAnswers({ tool: "question", input })).toBeUndefined();
    expect(
      questionAnswers({
        tool: "question",
        input: { questions: [{ question: "Which?" }] },
        output: `User has answered your questions: "Other?"="A". You can now continue with the user's answers in mind.`,
      }),
    ).toBeUndefined();
  });
});

describe("diff and labels", () => {
  test("counts added and removed lines", () => {
    const text = ["--- a/theme.css", "+++ b/theme.css", "@@ -1 +1 @@", "-old", "+new", "+also"].join("\n");
    expect(diffStat(text)).toEqual({ add: 2, del: 1 });
    expect(diffStat("{ \"ok\": true }")).toBeUndefined();
  });

  test("formats latency, permission, and a thinking preview", () => {
    withLocale("en", () => {
      expect(fmtLatency(840)).toBe("840ms");
      expect(fmtLatency(1500)).toBe("1.5s");
      expect(permissionLabel({ request_id: "r", decision: "deny", by: "user", reason: "outside the workspace" })).toBe(
        "Denied by you — outside the workspace",
      );
    });
    // Collapsed thinking follows the latest line, not the opening one.
    expect(thinkingPreview("  first line\nsecond")).toBe("second");
    expect(thinkingPreview("first\n\n  latest  \n")).toBe("latest");
  });

  test("a thought reports the span the backend measured", () => {
    const start = Date.parse("2026-10-22T10:00:00.000Z");
    withLocale("en", () => {
      expect(thinkingDuration(start, start + 12_400)).toBe("12s");
    });
    // No end, a stamp too small to be a real instant, or a clock that ran
    // backwards all have nothing honest to show.
    expect(thinkingDuration(start)).toBeUndefined();
    expect(thinkingDuration(20, 2000)).toBeUndefined();
    expect(thinkingDuration(start, start - 1)).toBeUndefined();
    // A thought that finished inside a second is done, not timed.
    expect(thinkingDuration(start, start + 795)).toBeUndefined();
  });

  test("a row carries a figure only for a wait the reader could feel", () => {
    withLocale("en", () => {
      expect(rowLatency(4)).toBeUndefined();
      expect(rowLatency(999)).toBeUndefined();
      expect(rowLatency(1000)).toBe("1.0s");
      expect(rowLatency(3400)).toBe("3.4s");
    });
    expect(rowLatency(undefined)).toBeUndefined();
  });

  test("an open thought pins its header instead of scrolling inside itself", () => {
    const src = readFileSync(join(import.meta.dir, "transcript.tsx"), "utf8");
    const block = src.slice(src.indexOf("function ThinkingBlock"), src.indexOf("function FileChip"));
    const body = block.slice(block.indexOf("when={open()}"));
    expect(body).not.toContain("max-h-72");
    expect(body).not.toContain("overflow-y-auto");
    expect(block.indexOf("sticky top-0")).toBeGreaterThan(-1);
    expect(block.indexOf("thinkingDuration")).toBeGreaterThan(-1);
  });

  test("a thinking preview is the end of the latest line, cut by displayed width", () => {
    const wide = (n: number) => "字".repeat(n);
    const narrow = (n: number) => "a".repeat(n);
    // Same character budget, half the width: CJK is cut near twice as early,
    // and the cut keeps the end so a growing line keeps changing.
    expect(thinkingPreview(wide(89))).toBe(`…${wide(44)}`);
    expect(thinkingPreview(narrow(89))).toBe(`…${narrow(88)}`);
    // Inside the budget neither is touched.
    expect(thinkingPreview(wide(44))).toBe(wide(44));
    expect(thinkingPreview(narrow(88))).toBe(narrow(88));
    const full = narrow(100);
    expect(thinkingPreview(full + "z").endsWith("z")).toBe(true);
    expect(thinkingPreview(full)).not.toBe(thinkingPreview(full + "z"));
  });

  test("a cut thinking preview prefers a word boundary near the newest text", () => {
    // The window opens a few letters into a word and a space sits inside the
    // quarter-width backstop, so the preview starts at the next word.
    const near = `${"w".repeat(20)} ${"v".repeat(80)}`;
    expect(thinkingPreview(near)).toBe(`…${"v".repeat(80)}`);
    // The space is further back than that: jumping to it would drop the line.
    const far = `${"w".repeat(70)} ${"v".repeat(30)}`;
    expect(thinkingPreview(far)).toBe(`…${"w".repeat(57)} ${"v".repeat(30)}`);
    // One enormous unbreakable token still gets cut rather than overflowing.
    expect(thinkingPreview(`see ${"y".repeat(200)}`)).toBe(`…${"y".repeat(88)}`);
  });

  test("units are the same number in both languages", () => {
    // `840ms` and `1.5s` are units, not prose: nothing about them is Chinese.
    withLocale("en", () => {
      expect(fmtLatency(840)).toBe("840ms");
      expect(fmtLatency(1500)).toBe("1.5s");
      expect(fmtLatency(12000)).toBe("12s");
      expect(fmtLatency(125000)).toBe("2m 05s");
      expect(fmtLatency(36923000)).toBe("10h 15m");
    });
    withLocale("zh", () => {
      expect(fmtLatency(840)).toBe("840ms");
      expect(fmtLatency(1500)).toBe("1.5s");
      expect(fmtLatency(12000)).toBe("12s");
      expect(fmtLatency(125000)).toBe("2m 05s");
      expect(fmtLatency(36923000)).toBe("10h 15m");
    });
  });

  test("elapsed time ticks in whole seconds, then borrows latency's scale", () => {
    const start = "2026-10-20T10:00:00.000Z";
    const now = Date.parse("2026-10-20T10:02:05.000Z");
    // A stamp that means nothing is no answer — the row keeps its word then.
    expect(fmtElapsed("not a time", now)).toBeUndefined();
    // A clock slightly behind the event's reads as just started, never negative.
    expect(fmtElapsed("2026-10-20T10:00:01.000Z", Date.parse("2026-10-20T10:00:00.000Z"))).toBe("0s");
    // Whole seconds under a minute — a figure that ticks says 9s, not 9.0s.
    expect(fmtElapsed(start, Date.parse("2026-10-20T10:00:09.900Z"))).toBe("9s");
    expect(fmtElapsed(start, now)).toBe("2m 05s");
    expect(fmtElapsed(start, Date.parse("2026-10-20T11:15:00.000Z"))).toBe("1h 15m");
  });

  test("latency climbs ms → tenths → seconds → minutes → hours", () => {
    withLocale("en", () => {
      expect(fmtLatency(999)).toBe("999ms");
      expect(fmtLatency(1500)).toBe("1.5s");
      expect(fmtLatency(59000)).toBe("59s");
      // Minutes and hours floor the lower unit and zero-pad it: a remainder
      // that looks like rounding (`59.9s`) still reads `59s`.
      expect(fmtLatency(60000)).toBe("1m 00s");
      expect(fmtLatency(125000)).toBe("2m 05s");
      expect(fmtLatency(3599000)).toBe("59m 59s");
      expect(fmtLatency(3600000)).toBe("1h 00m");
      expect(fmtLatency(36923000)).toBe("10h 15m");
      expect(fmtLatency(undefined)).toBeUndefined();
    });
  });

  test("tools that wait on the reader count as interactive", () => {
    for (const tool of ["question", "ask", "askuserquestion", "ask_user_question", "Question", "ASK"]) {
      expect(isInteractiveTool(tool)).toBe(true);
    }
    for (const tool of ["bash", "read", "task", "browser_use", ""]) {
      expect(isInteractiveTool(tool)).toBe(false);
    }
  });

  test("call status reads in the window's language", () => {
    withLocale("en", () => {
      expect(statusLabel("pending")).toBe("Running");
      expect(statusLabel("error")).toBe("Failed");
      expect(statusLabel("interrupted")).toBe("Stopped");
      expect(statusLabel("ok")).toBeUndefined();
    });
    withLocale("zh", () => {
      expect(statusLabel("pending")).toBe("运行中");
      expect(statusLabel("error")).toBe("失败");
      expect(statusLabel("interrupted")).toBe("已停止");
      expect(statusLabel("ok")).toBeUndefined();
    });
  });

  test("a pending call only runs while the session is live", () => {
    const pending = { status: "pending" as const, permission: undefined };
    const ask = {
      status: "pending" as const,
      permission: { request_id: "r" },
    };
    withLocale("en", () => {
      expect(toolStatusLabel(pending, true)).toEqual({ text: "Running", tone: "live" });
      expect(toolStatusLabel(pending, false)).toEqual({ text: "Unfinished", tone: "muted" });
      // A parked permission prompt waits on the reader, not on the agent.
      expect(toolStatusLabel(ask, true)).toEqual({ text: "Needs permission", tone: "permission" });
      expect(toolStatusLabel(ask, false)).toEqual({ text: "Unfinished", tone: "muted" });
      expect(toolStatusLabel({ status: "ok", permission: undefined }, true)).toBeUndefined();
      expect(toolStatusLabel({ status: "interrupted", permission: undefined }, true)).toEqual({
        text: "Stopped",
        tone: "muted",
      });
      expect(toolStatusLabel({ status: "error", permission: undefined }, true)).toEqual({
        text: "Failed",
        tone: "danger",
      });
      // A deny speaks first, whatever the status.
      expect(
        toolStatusLabel(
          { status: "pending", permission: { request_id: "r", decision: "deny", by: "user" } },
          false,
        ),
      ).toEqual({ text: "Denied", tone: "danger" });
    });
    withLocale("zh", () => {
      expect(toolStatusLabel(pending, false)).toEqual({ text: "未完成", tone: "muted" });
    });
  });

  test("the permission sentence is composed per language", () => {
    // English puts the actor after the verb, Chinese before it, so the same
    // decision reads `Denied by you` in one window and `你已拒绝` in the other.
    withLocale("en", () => {
      expect(permissionLabel({ request_id: "r", decision: "deny", by: "user" })).toBe("Denied by you");
      expect(permissionLabel({ request_id: "r", decision: "deny", by: "policy" })).toBe("Denied by policy");
      expect(permissionLabel({ request_id: "r", decision: "allow", by: "auto" })).toBe("Allowed by the session");
      expect(permissionLabel({ request_id: "r", decision: "deny", by: "user", reason: "outside the workspace" })).toBe(
        "Denied by you — outside the workspace",
      );
      expect(permissionLabel({ request_id: "r" })).toBe("Waiting for permission");
      expect(permissionLabel(undefined)).toBeUndefined();
    });
    withLocale("zh", () => {
      expect(permissionLabel({ request_id: "r", decision: "deny", by: "user" })).toBe("你已拒绝");
      expect(permissionLabel({ request_id: "r", decision: "deny", by: "policy" })).toBe("策略已拒绝");
      expect(permissionLabel({ request_id: "r", decision: "allow", by: "auto" })).toBe("本会话已允许");
      // The reason is the backend's, and stays in the backend's words.
      expect(permissionLabel({ request_id: "r", decision: "deny", by: "user", reason: "outside the workspace" })).toBe(
        "你已拒绝 — outside the workspace",
      );
      expect(permissionLabel({ request_id: "r" })).toBe("等待授权");
      expect(permissionLabel(undefined)).toBeUndefined();
    });
  });

  test("an unattributed decision drops the actor instead of guessing one", () => {
    withLocale("en", () => {
      expect(permissionLabel({ request_id: "r", decision: "deny" })).toBe("Denied");
    });
    withLocale("zh", () => {
      expect(permissionLabel({ request_id: "r", decision: "deny" })).toBe("已拒绝");
    });
  });

  test("the verdict and its rule stay separate pieces", () => {
    // `default` is the policy's fallback, not a rule called default: pasted
    // after a dash it read like an identifier the reader was supposed to know.
    withLocale("en", () => {
      const policy = { request_id: "r", decision: "allow" as const, by: "policy" as const, reason: "default" };
      expect(permissionVerdict(policy)).toBe("Allowed by policy");
      expect(permissionReason(policy)).toBe("default policy");
      expect(permissionLabel(policy)).toBe("Allowed by policy — default policy");
      expect(
        permissionReason({ ...policy, rule_id: "safe-git", reason: "matched rule safe-git" }),
      ).toBe("safe-git");
      expect(permissionReason({ request_id: "r" })).toBeUndefined();
    });
    withLocale("zh", () => {
      const policy = { request_id: "r", decision: "allow" as const, by: "policy" as const, reason: "default" };
      expect(permissionVerdict(policy)).toBe("策略已允许");
      expect(permissionReason(policy)).toBe("默认策略");
      expect(permissionLabel(policy)).toBe("策略已允许 — 默认策略");
    });
  });
});

describe("tool call icons", () => {
  test("read is a document, not the files drawer", () => {
    expect(toolIcon("read")).toBe("page");
    expect(toolIcon("view")).toBe("page");
    expect(toolIcon("Read")).toBe("page");
  });

  test("a name search is a folder and a content search keeps the glass", () => {
    expect(toolIcon("glob")).toBe("folder");
    expect(toolIcon("Glob")).toBe("folder");
    expect(toolIcon("grep")).toBe("search");
    expect(toolIcon("search")).toBe("search");
  });

  test("a subagent is a fork, and an unknown tool stays a wrench", () => {
    expect(toolIcon("task")).toBe("fork");
    expect(toolIcon("Task")).toBe("fork");
    expect(toolIcon("browser_use")).toBe("wrench");
  });

  test("the remaining kinds keep the mark that matches the action", () => {
    expect(toolIcon("bash")).toBe("terminal");
    expect(toolIcon("execute")).toBe("terminal");
    expect(toolIcon("edit")).toBe("pencil");
    expect(toolIcon("write")).toBe("pencil");
    expect(toolIcon("webfetch")).toBe("globe");
    expect(toolIcon("websearch")).toBe("globe");
    expect(toolIcon("todowrite")).toBe("list");
  });

  test("a read whose path is an image is a picture, not a page", () => {
    expect(toolIcon("read", { filePath: "/tmp/shot.png" })).toBe("image");
    expect(toolIcon("read", { path: "a/b/pic.webp" })).toBe("image");
    expect(toolIcon("read", { filePath: "/tmp/notes.txt" })).toBe("page");
    expect(toolIcon("read", { filePath: "/tmp/shot.png.zip" })).toBe("page");
    expect(toolIcon("read")).toBe("page");
    expect(toolIcon("browser_screenshot")).toBe("image");
  });

  test("the transcript row and the permission card both ask for that mark", () => {
    const transcript = readFileSync(join(import.meta.dir, "transcript.tsx"), "utf8");
    const prompts = readFileSync(join(import.meta.dir, "session-prompts.tsx"), "utf8");
    const icons = readFileSync(join(import.meta.dir, "icons.tsx"), "utf8");
    expect(transcript).toContain("toolIcon(props.call.tool, props.call.input)");
    expect(transcript).not.toContain('return "files"');
    expect(prompts).toContain("return toolIcon(tool, input)");
    expect(prompts).not.toContain('return "files"');
    expect(icons).toContain('name === "page"');
  });
});

describe("transcript reading details", () => {
  const transcript = readFileSync(join(import.meta.dir, "transcript.tsx"), "utf8");
  const markdown = readFileSync(join(import.meta.dir, "md.tsx"), "utf8");
  const prompts = readFileSync(join(import.meta.dir, "session-prompts.tsx"), "utf8");
  const theme = readFileSync(join(import.meta.dir, "theme.css"), "utf8");

  test("the streaming caret lives at the end of the markdown, not on a new line", () => {
    expect(transcript).toContain('text={block().text} live={props.live}');
    expect(markdown).toContain("withCaret(paint(last, false))");
    expect(markdown).toContain("target.append(caret)");
    expect(transcript).not.toContain("props.message.content.some((block) => block.type === \"text\")");
  });

  test("every expanded shell command stays available in full", () => {
    const command = transcript.slice(transcript.indexOf("const command = () =>"), transcript.indexOf("/** A pending call"));
    expect(command).toContain("props.call.input?.command ?? props.call.input?.cmd");
    expect(command).toContain('return typeof c === "string" ? c : undefined');
    expect(command).not.toContain("c.length");
    expect(command).not.toContain('c.includes("\\n")');
  });

  test("shell output and permission prompts share the command highlighter", () => {
    expect(transcript).toContain('<CodeTokens source={props.command!} label="sh" />');
    expect(prompts).toContain('<CodeTokens source={view.command} label="sh" />');
    expect(theme).toContain(".tok-func    { @apply text-syntax-function; }");
    expect(theme).toContain(".tok-prop    { @apply text-syntax-property; }");
  });

  test("copy controls cannot cover the first output line", () => {
    const wells = transcript.slice(transcript.indexOf("function ShellWell"), transcript.indexOf("type ChildSession"));
    expect(wells).not.toContain("<CopyButton");
    expect(wells).not.toContain("pr-16");
  });

  test("user bubbles keep the space between paragraphs", () => {
    expect(theme).toContain(".md-bubble p + p { @apply mt-2.5; }");
    expect(theme).not.toContain(".md-bubble p { margin: 0; }");
  });

  test("split assistant parts keep the same rhythm and user text follows content size", () => {
    expect(theme).toContain(".transcript-message .md + .md { @apply mt-3; }");
    expect(transcript).toContain('class="user-message-text whitespace-pre-wrap break-words"');
    expect(theme).toContain("html[data-content-size] :is(.md, .user-message-text)");
  });
});

describe("ACP tool kinds", () => {
  test("ACP's kinds read like their OpenCode counterparts", () => {
    expect(toolKind("execute")).toBe("shell");
    expect(toolKind("search")).toBe("search");
    expect(toolKind("delete")).toBe("edit");
    expect(toolKind("move")).toBe("edit");
  });
});

describe("messageText", () => {
  test("joins only text blocks, preserving markdown and whitespace", () => {
    const blocks = [
      { type: "thinking", text: "private reasoning" },
      { type: "text", text: "first line\n\n- a **list**" },
      { type: "image", mime: "image/png", data: "AAAA" },
      { type: "file_ref", path: "src/a.ts" },
      { type: "text", text: "  second  " },
    ] as const;
    expect(messageText(blocks)).toBe("first line\n\n- a **list**\n  second  ");
  });

  test("non-text and empty input yield an empty string", () => {
    expect(messageText([])).toBe("");
    expect(messageText([{ type: "thinking", text: "only thoughts" }])).toBe("");
  });
});

describe("scheduled user prompts", () => {
  test("splits provenance from public text without mutating the stored blocks", () => {
    const blocks = [
      { type: "text", text: "[scheduled: daily] review]\r\n\r\nReply with OK" },
      { type: "file_ref", path: "src/a.ts" },
    ] as const;
    expect(splitScheduledPrompt(blocks)).toEqual({
      name: "daily] review",
      blocks: [
        { type: "text", text: "Reply with OK" },
        { type: "file_ref", path: "src/a.ts" },
      ],
    });
    expect(userMessageText(blocks)).toBe("Reply with OK");
    expect(messageText(blocks)).toBe("[scheduled: daily] review]\r\n\r\nReply with OK");
    expect(blocks[0].text).toContain("[scheduled:");
  });

  test("removes the transport run id with the provenance header", () => {
    const blocks = [{ type: "text", text: "[scheduled: daily] [run: run_123]\n\nReply with OK" }] as const;
    expect(splitScheduledPrompt(blocks)).toEqual({
      name: "daily",
      blocks: [{ type: "text", text: "Reply with OK" }],
    });
    expect(userMessageText(blocks)).toBe("Reply with OK");
  });

  test("ordinary and malformed messages keep their text exactly as written", () => {
    const ordinary = [{ type: "text", text: "Explain [scheduled: demo]\n\nto me" }] as const;
    const noBlankLine = [{ type: "text", text: "[scheduled: demo]\nnot a header" }] as const;
    const notFirst = [
      { type: "thinking", text: "private" },
      { type: "text", text: "[scheduled: demo]\n\nnot the first block" },
    ] as const;
    expect(splitScheduledPrompt(ordinary)).toBeUndefined();
    expect(splitScheduledPrompt(noBlankLine)).toBeUndefined();
    expect(splitScheduledPrompt(notFirst)).toBeUndefined();
    expect(userMessageText(ordinary)).toBe(ordinary[0].text);
  });
});

describe("relayed user prompts", () => {
  test("splits the sending session from the text another session sent", () => {
    const blocks = [
      { type: "text", text: "[from session: opencode:ses_a]\r\n\r\nAnalyse scrolling" },
      { type: "file_ref", path: "src/a.ts" },
    ] as const;
    expect(splitRelayedPrompt(blocks)).toEqual({
      source: "opencode:ses_a",
      blocks: [
        { type: "text", text: "Analyse scrolling" },
        { type: "file_ref", path: "src/a.ts" },
      ],
    });
    expect(userMessageText(blocks)).toBe("Analyse scrolling");
    expect(blocks[0].text).toContain("[from session:");
  });

  test("ordinary and malformed messages keep their text exactly as written", () => {
    const ordinary = [{ type: "text", text: "Quote [from session: x]\n\nhere" }] as const;
    const noBlankLine = [{ type: "text", text: "[from session: x]\nnot a header" }] as const;
    const notFirst = [
      { type: "thinking", text: "private" },
      { type: "text", text: "[from session: x]\n\nnot the first block" },
    ] as const;
    expect(splitRelayedPrompt(ordinary)).toBeUndefined();
    expect(splitRelayedPrompt(noBlankLine)).toBeUndefined();
    expect(splitRelayedPrompt(notFirst)).toBeUndefined();
    expect(userMessageText(ordinary)).toBe(ordinary[0].text);
  });
});

describe("hasMessageContent", () => {
  test("empty or blank content means the row renders nothing", () => {
    expect(hasMessageContent([])).toBe(false);
    expect(hasMessageContent([{ type: "text", text: "   " }])).toBe(false);
    expect(hasMessageContent([{ type: "text", text: "" }])).toBe(false);
    expect(hasMessageContent([{ type: "thinking", text: "  \n " }])).toBe(false);
  });

  test("non-blank text or thinking counts as content", () => {
    expect(hasMessageContent([{ type: "text", text: "hi" }])).toBe(true);
    expect(hasMessageContent([{ type: "thinking", text: "reasoning" }])).toBe(true);
    expect(
      hasMessageContent([
        { type: "text", text: "  " },
        { type: "thinking", text: "working it out" },
      ]),
    ).toBe(true);
  });

  test("images and file refs always show something", () => {
    expect(hasMessageContent([{ type: "image", mime: "image/png", data: "AAAA" }])).toBe(true);
    expect(hasMessageContent([{ type: "file_ref", path: "src/a.ts" }])).toBe(true);
  });
});

describe("goalMetReply", () => {
  test("a reply that is only the completion line is the seam", () => {
    expect(goalMetReply([{ type: "text", text: "GOAL MET" }])).toBe(true);
    expect(goalMetReply([{ type: "text", text: "  GOAL MET  \n" }])).toBe(true);
  });

  test("a reply with anything else stays a normal message", () => {
    expect(goalMetReply([{ type: "text", text: "done\nGOAL MET" }])).toBe(false);
    expect(goalMetReply([{ type: "text", text: "not yet" }])).toBe(false);
    expect(goalMetReply([
      { type: "thinking", text: "checking" },
      { type: "text", text: "GOAL MET" },
    ])).toBe(false);
    expect(goalMetReply([
      { type: "text", text: "GOAL MET" },
      { type: "image", mime: "image/png", data: "AAAA" },
    ])).toBe(false);
  });

  test("the transcript draws that reply as the completion seam, and the strip says the goal is done", () => {
    const transcript = readFileSync(join(import.meta.dir, "transcript.tsx"), "utf8");
    const bar = readFileSync(join(import.meta.dir, "goal-bar.tsx"), "utf8");
    expect(transcript).toContain("goalMetReply(");
    expect(transcript).toContain('t("goal.met_reply")');
    expect(bar).toContain('t("goal.met")');
    expect(bar).toContain('t("goal.restart")');
  });
});

describe("assistantMetrics", () => {
  const start = Date.parse("2026-10-22T10:00:00.000Z");
  const completed = start + 5000;
  const base: Parameters<typeof assistantMetrics>[0] = {
    content: [],
    latency_ms: 5000,
    usage: { input: 10, output: 30, reasoning: 100 },
    ts: new Date(completed).toISOString(),
  };

  test("uses the first thinking clock and only output tokens", () => {
    expect(assistantMetrics({
      ...base,
      content: [
        { type: "thinking", text: "reasoning", started_ms: start + 1500 },
        { type: "text", text: "answer", started_ms: start + 2500 },
      ],
    })).toEqual({ ttft_ms: 1500, output_tps: 30000 / 3500 });
  });

  test("uses text when its native clock comes before thinking", () => {
    expect(assistantMetrics({
      ...base,
      content: [
        { type: "thinking", text: "reasoning", started_ms: start + 1200 },
        { type: "text", text: "answer", started_ms: start + 800 },
      ],
    })).toEqual({ ttft_ms: 800, output_tps: 30000 / 4200 });
  });

  test("skips blank output and reports TTFT without usage", () => {
    const { usage: _usage, ...withoutUsage } = base;
    expect(assistantMetrics({
      ...withoutUsage,
      content: [
        { type: "text", text: "  ", started_ms: start + 100 },
        { type: "text", text: "answer", started_ms: start + 1000 },
      ],
    })).toEqual({ ttft_ms: 1000 });
  });

  test("hides partial messages and missing or invalid inputs", () => {
    const content = [{ type: "text" as const, text: "answer", started_ms: start + 1000 }];
    expect(assistantMetrics({ ...base, content, usage: { input: 10, output: 0 }, partial: undefined })).toEqual({
      ttft_ms: 1000,
    });
    expect(assistantMetrics({ ...base, content, partial: true })).toEqual({});
    expect(assistantMetrics({ ...base, content, latency_ms: undefined })).toEqual({});
    expect(assistantMetrics({ ...base, content, latency_ms: -1 })).toEqual({});
    expect(assistantMetrics({ ...base, content, ts: "not a date" })).toEqual({});
    expect(assistantMetrics({ ...base, content: [{ type: "text", text: "answer" }] })).toEqual({});
    expect(assistantMetrics({ ...base, content: [{ type: "text", text: "answer", started_ms: 20 }] })).toEqual({});
  });

  test("hides negative TTFT and a zero output window independently", () => {
    expect(assistantMetrics({
      ...base,
      content: [{ type: "text", text: "answer", started_ms: start - 1 }],
    })).toEqual({ output_tps: 30000 / 5001 });
    expect(assistantMetrics({
      ...base,
      content: [{ type: "text", text: "answer", started_ms: completed }],
    })).toEqual({ ttft_ms: 5000 });
    expect(assistantMetrics({
      ...base,
      usage: { input: 10, output: -1 },
      content: [{ type: "text", text: "answer", started_ms: start + 1000 }],
    })).toEqual({ ttft_ms: 1000 });
  });
});

describe("assistantNotice", () => {
  const cancels = [
    "Aborted",
    "AbortError",
    "MessageAbortedError",
    "The operation was aborted.",
    "The operation was aborted",
    "  aborted  ",
  ];
  test.each(cancels)("known cancellation %j reads as stopped in English", (err) => {
    withLocale("en", () => {
      expect(assistantNotice(err)).toEqual({ kind: "stopped", text: "Generation stopped" });
    });
  });
  test.each(cancels)("known cancellation %j reads as stopped in Chinese", (err) => {
    withLocale("zh", () => {
      expect(assistantNotice(err)).toEqual({ kind: "stopped", text: "已停止生成" });
    });
  });

  test("missing or blank error means no notice", () => {
    expect(assistantNotice(undefined)).toBeUndefined();
    expect(assistantNotice("")).toBeUndefined();
    expect(assistantNotice("   ")).toBeUndefined();
  });

  test("genuine errors pass through unchanged", () => {
    expect(assistantNotice("API quota exceeded")).toEqual({ kind: "error", text: "API quota exceeded" });
    // Mentions of aborting do not downgrade a real failure.
    expect(assistantNotice("Request failed: Aborted upstream connection")).toEqual({
      kind: "error",
      text: "Request failed: Aborted upstream connection",
    });
  });

  test("only explicit length finishes read as truncated", () => {
    expect(isLengthStop("length")).toBe(true);
    expect(isLengthStop("max_tokens")).toBe(true);
    expect(isLengthStop("stop")).toBe(false);
    expect(isLengthStop("tool-calls")).toBe(false);
    expect(isLengthStop(undefined)).toBe(false);
  });
});

describe("replyInterrupted", () => {
  test("a partial is stream evidence, not an interruption", () => {
    expect(replyInterrupted({ partial: true })).toBe(false);
  });

  test("the adapter's own mark counts", () => {
    expect(replyInterrupted({ stop_reason: "interrupted" })).toBe(true);
  });

  test("the UI gives a late completed final a chance to cancel the warning", () => {
    const transcript = readFileSync(join(import.meta.dir, "transcript.tsx"), "utf8");
    expect(transcript).toContain("createDebouncer(1500)");
    expect(transcript).toContain("confirmInterruption.cancel()");
    expect(transcript).toContain("confirmInterruption.schedule(() => setCutOff(true))");
  });

  test("a finished reply is never interrupted", () => {
    expect(replyInterrupted({ stop_reason: "stop" })).toBe(false);
    expect(replyInterrupted({})).toBe(false);
    expect(replyInterrupted({ stop_reason: "length" })).toBe(false);
  });
});

describe("silentEmptyReply", () => {
  const msg = (patch: object) => ({ content: [], ...patch });

  test("a finished reply with nothing and no reason is silent", () => {
    // The turn reads as a prompt nobody answered; this is the case that needs a mark.
    expect(silentEmptyReply(msg({}))).toBe(true);
    expect(silentEmptyReply(msg({ stop_reason: "stop" }))).toBe(true);
    expect(silentEmptyReply(msg({ content: [{ type: "text", text: "  " }] }))).toBe(true);
  });

  test("a message still streaming is not empty yet", () => {
    expect(silentEmptyReply(msg({ partial: true }))).toBe(false);
  });

  test("a tool-call carrier is content by way of its calls", () => {
    // Its calls render in their own rows; the message was never meant to hold text.
    expect(silentEmptyReply(msg({ stop_reason: "tool-calls" }))).toBe(false);
  });

  test("an interrupted reply and a failed one already carry their why", () => {
    expect(silentEmptyReply(msg({ stop_reason: "interrupted" }))).toBe(false);
    expect(isInterruptedStop("interrupted")).toBe(true);
    // A stop the reader asked for is the same shape, a different word.
    expect(isStoppedStop("stopped")).toBe(true);
    expect(silentEmptyReply(msg({ stop_reason: "stopped" }))).toBe(false);
    expect(silentEmptyReply(msg({ error: "boom" }))).toBe(false);
    expect(silentEmptyReply(msg({ structured: null }))).toBe(false);
  });

  test("content is not empty", () => {
    expect(silentEmptyReply(msg({ content: [{ type: "text", text: "hi" }] }))).toBe(false);
    expect(silentEmptyReply(msg({ content: [{ type: "thinking", text: "hmm" }] }))).toBe(false);
    expect(silentEmptyReply(msg({ content: [{ type: "file_ref", path: "a.ts" }] }))).toBe(false);
  });
});

describe("waitingOnChild", () => {
  test("is a task call the child has not answered yet", () => {
    expect(waitingOnChild([{ tool: "task", status: "pending" }])).toBe(true);
    expect(waitingOnChild([{ tool: "task", status: "ok" }])).toBe(false);
    expect(waitingOnChild([{ tool: "bash", status: "pending" }])).toBe(false);
    expect(waitingOnChild([])).toBe(false);
  });
});

describe("interruptionNotice", () => {
  const cut = { stop_reason: "interrupted" };
  const alive = { live: false, waiting: false, ended: false, tail: true };

  test("never marks the reply a live session is still writing", () => {
    // The adapter's interrupted final is provisional here: the same message may
    // still be completed. Flashing a warning and taking it back is the bug.
    expect(interruptionNotice(cut, { ...alive, live: true })).toBe("none");
    expect(interruptionNotice(cut, alive)).toBe("none");
  });

  test("stays quiet while the turn waits on a child", () => {
    expect(interruptionNotice(cut, { ...alive, waiting: true })).toBe("none");
  });

  test("marks a reply the session has already left behind", () => {
    expect(interruptionNotice(cut, { ...alive, tail: false })).toBe("interrupted");
  });

  test("marks the tail once the session has ended", () => {
    expect(interruptionNotice(cut, { ...alive, ended: true })).toBe("interrupted");
  });

  test("a stop the reader asked for is a fact, not a suspicion", () => {
    expect(interruptionNotice({ stop_reason: "stopped" }, alive)).toBe("stopped");
    expect(interruptionNotice({ stop_reason: "stopped" }, { ...alive, live: true })).toBe("none");
  });

  test("an ordinary reply is never marked", () => {
    expect(interruptionNotice({}, alive)).toBe("none");
    expect(interruptionNotice({ stop_reason: "stop" }, alive)).toBe("none");
    expect(interruptionNotice({ partial: true }, alive)).toBe("none");
  });
});

describe("classifyReplyError", () => {
  test("reads an OpenAI bearer failure as auth", () => {
    expect(
      classifyReplyError(
        "unexpected status 401 Unauthorized: Missing bearer or basic authentication in header, url: https://api.openai.com/v1/responses",
      ),
    ).toBe("auth");
  });

  test("reads a 400 context overflow as context before the status can mean anything else", () => {
    expect(
      classifyReplyError("unexpected status 400 Bad Request: prompt is too long: 21334 tokens > 20000 maximum"),
    ).toBe("context");
    expect(classifyReplyError("context_length_exceeded: maximum context window exceeded")).toBe("context");
  });

  test("separates limits, network failures and the remainder", () => {
    expect(classifyReplyError("unexpected status 429 Too Many Requests: rate limit reached")).toBe("rate_limit");
    expect(classifyReplyError("overloaded_error: the service is overloaded")).toBe("rate_limit");
    expect(classifyReplyError("fetch failed: socket hang up")).toBe("network");
    expect(classifyReplyError("unexpected status 502 Bad Gateway")).toBe("network");
    expect(classifyReplyError("the model stopped in an unexpected way")).toBe("other");
  });
});
