/** Every string the reading pane owns: thinking blocks, tool cards, payloads, JSON trees. */
export default {
  // Tool verbs. What gets translated is the word on screen, not the tool name:
  // an unknown tool falls back to `call.tool` capitalised and never reaches here.
  // Bash/Read/Write stay as typed in both languages — a literal gloss of a
  // command the reader just ran is harder to recognise, not easier.
  "tool.verb.bash": "Bash",
  "tool.verb.code": "Script",
  "tool.subcalls": "Calls",
  "tool.verb.read": "Read",
  "tool.verb.write": "Write",
  "tool.verb.edit": "Edit",
  "tool.verb.glob": "Glob",
  "tool.verb.search": "Search",
  "tool.verb.fetch": "Fetch",
  "tool.verb.plan": "Plan",
  "tool.verb.task": "Subagent",
  "tool.verb.question": "Question",
  "tool.terminal.noOutput": "No new output",

  "tool.search.in": "in {path}",
  "plan.items.one": "{n} item",
  "plan.items.other": "{n} items",

  // Durations are units, so both languages are byte-identical: `840ms`, `1.5s`, `12s`, `2m 05s`.
  "latency.ms": "{n}ms",
  "latency.s.tenth": "{n}s",
  "latency.s": "{n}s",
  "latency.m": "{m}m {s}s",
  "latency.h": "{h}h {m}m",

  "status.running": "Running",
  "status.failed": "Failed",
  "status.stopped": "Stopped",
  "status.unfinished": "Unfinished",

  "tool.status.denied": "Denied",
  "tool.status.needs_permission": "Needs permission",
  "tool.copyOutput": "Copy output",
  "tool.copyCommand": "Copy command",
  "tool.output.hide": "Hide output",
  "tool.output.show": "Show output",

  // The permission sentence is assembled per language: English puts the actor
  // after the verb with a space (`Denied by you`), Chinese puts it first and
  // tight (`你已拒绝`). Word order does not survive the split, so `permission.by`
  // is a two-slot frame each language fills its own way. `permission.reason`
  // arrives from the backend and is passed through verbatim.
  "permission.pending": "Waiting for permission",
  "permission.denied": "Denied",
  "permission.allowed": "Allowed",
  "permission.reason.default": "default policy",
  "permission.by": "{verb} by {actor}",
  "permission.with_reason": "{verb} — {reason}",
  "permission.actor.you": "you",
  "permission.actor.policy": "policy",
  "permission.actor.session": "the session",

  "transcript.thinking": "Thinking",
  "transcript.thought": "Thought",
  "transcript.thoughtRun.one": "{n} thought",
  "transcript.thoughtRun.other": "{n} thoughts",
  "transcript.stopped": "Generation stopped",
  "transcript.image": "image",
  "transcript.image.view": "View image",
  "transcript.image.copy": "Copy image",
  "transcript.image.save": "Save image…",
  "transcript.image.saved": "Saved to {path}",
  "transcript.image.close": "Close",
  "transcript.toolRun.one": "{n} tool call",
  "transcript.toolRun.other": "{n} tool calls",
  "transcript.toolRun.read.one": "Read {n} file",
  "transcript.toolRun.read.other": "Read {n} files",
  "transcript.toolRun.edit.one": "Edited {n} file",
  "transcript.toolRun.edit.other": "Edited {n} files",
  "transcript.toolRun.search.one": "{n} search",
  "transcript.toolRun.search.other": "{n} searches",
  "transcript.toolRun.shell.one": "Ran {n} command",
  "transcript.toolRun.shell.other": "Ran {n} commands",
  "transcript.toolRun.more.one": "{n} other call",
  "transcript.toolRun.more.other": "{n} other calls",

  "payload.copy": "Copy",
  "payload.copied": "Copied",
  "payload.empty": "None",

  // The chip on a fenced block in a message. Its own two words rather than the
  // payload's: that one names a tool's input or output, this one names the code
  // the model wrote, and the two should be free to read differently.
  "code.copy": "Copy",
  "code.copied": "Copied",

  "json.tree.collapse": "Collapse",
  "json.tree.expand": "Expand",

  // Collapsed-container sketches. These describe data rather than chrome, so the
  // two languages are byte-identical and the preview still reads as JSON.
  "json.summary.array": "[{n}]",
  "json.summary.object": "{{shown}}",
  "json.summary.object.truncated": "{{shown}, …}",
  "json.summary.object.empty": "{}",

  // Shown when a diagram could not be drawn. The sentence already says "this is
  // mermaid source", so what follows is the engine's reason rather than a second
  // statement that rendering failed — a reader needs the why, not the what.
  "diagram.failed": "Could not render the Mermaid diagram. Showing the source.",

  // The run status line: what the agent is doing while the transcript stops
  // moving. Every word is a fact that was received, and even not-knowing has a
  // word of its own — that is the reason the line exists.
  // Session activity bar. Every word maps to a received fact; elapsed silence never recolours healthy work.
  "run.phase.idle": "Idle",
  "run.phase.offline": "Connection lost, reconnecting…",
  "run.phase.needsAuth": "Waiting for your approval",
  "run.phase.needsReply": "Waiting for your answer",
  "run.phase.retry": "Retry {n} in progress",
  "run.phase.retrying": "Retrying",
  "run.phase.compacting": "Compacting context",
  "run.phase.tool": "Running {tool}",
  "run.phase.streaming": "Generating",
  "run.phase.thinking": "Thinking",
  "run.phase.working": "Working…",
  "run.phase.awaiting": "Waiting for model response…",

  "run.bar.running": "Running",
  "run.bar.linkOk": "Connected",
  "run.bar.linkDown": "Link down",
  "run.bar.quietMinutes": "No new output for {n}m",
  "run.bar.tipStage": "Stage",
  "run.bar.tipRunTime": "Run time",
  "run.bar.tipLink": "Heartbeat",
  "run.bar.heartbeatAgo": "{ago} ago",
  "run.bar.notYet": "Not yet received",
  "run.bar.jumpInput": "Jump to pending approval or question",
  "run.bar.jumpShort": "Review",
} as const;
