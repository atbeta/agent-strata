/**
 * What the agent picker should show.
 *
 * An agent belongs to its conversation. OpenCode's own TUI reads it back from
 * the session when the session changes — "Initialize agent/model/variant from
 * last user message when session changes" — and takes it only when it names
 * a primary agent, because a subagent is not something the reader picks. So a
 * session that names an agent keeps it, and only a session with none of its
 * own takes the default.
 *
 * `undefined` means leave the picker alone: the reader has moved it and the
 * session has not caught up yet.
 */
export function agentForComposer(input: {
  /** the reader moved the picker; theirs stands until the session agrees */
  touched: boolean;
  /** the session's own view is in hand */
  ready: boolean;
  /** the agent the session is using */
  inherited: string | undefined;
  /** the agents this session can use */
  agents: readonly { name: string; mode?: string }[];
}): string | undefined {
  if (input.touched) return undefined;
  if (input.ready && input.inherited) {
    const known = input.agents.find((agent) => agent.name === input.inherited);
    // A subagent answered that. It is not something the reader picks.
    if (known && known.mode !== "subagent") return input.inherited;
  }
  return input.agents[0]?.name;
}
