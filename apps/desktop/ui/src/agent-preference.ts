type AgentChoice = { name: string; mode?: string };

/**
 * A name the reader can pick. A subagent is not one of those, and neither is
 * a name this session does not offer — sending it would ask the backend for
 * an agent it does not have.
 */
function primaryAgent(name: string | undefined, agents: readonly AgentChoice[]): string | undefined {
  if (!name) return undefined;
  const known = agents.find((agent) => agent.name === name);
  if (!known || known.mode === "subagent") return undefined;
  return name;
}

/**
 * The agent the session is using.
 *
 * The session-level copy comes from the switch event. The replies are the
 * fallback for a session that has none yet, and a subagent's reply is skipped:
 * the last message in a session that handed work off is often the subagent,
 * and offering that name would send it back and switch the session onto it.
 * `replyAgents` is oldest first. `repliesNewestFirst` is the same walk without
 * a copied array: the caller stops being asked once a primary agent is found.
 */
export function agentInherited(input: {
  sessionAgent?: string;
  replyAgents?: readonly (string | undefined)[];
  repliesNewestFirst?: Iterable<string | undefined>;
  agents: readonly AgentChoice[];
}): string | undefined {
  const direct = primaryAgent(input.sessionAgent, input.agents);
  if (direct) return direct;
  const replies = input.repliesNewestFirst ?? newestFirst(input.replyAgents ?? []);
  for (const reply of replies) {
    const name = primaryAgent(reply, input.agents);
    if (name) return name;
  }
  return undefined;
}

function* newestFirst(agents: readonly (string | undefined)[]): Generator<string | undefined> {
  for (let i = agents.length - 1; i >= 0; i--) yield agents[i];
}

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
 * `undefined` means leave the picker alone: the reader has moved it, or the
 * session's own view is not in hand yet. Guessing the first agent in that
 * gap is what sent `build` for a session that was on something else.
 */
export function agentForComposer(input: {
  /** the reader moved the picker; theirs stands until the session agrees */
  touched: boolean;
  /** the session's own view is in hand */
  ready: boolean;
  /** the agent the session is using */
  inherited: string | undefined;
  /** the agents this session can use */
  agents: readonly AgentChoice[];
}): string | undefined {
  if (input.touched || !input.ready) return undefined;
  const inherited = primaryAgent(input.inherited, input.agents);
  if (inherited) return inherited;
  return input.agents[0]?.name;
}
