import type { WorktreeDelegation } from "@agent-strata/plugin-worktree";
import { machineTier } from "./connections";
import { worktreeAdd } from "./worktree";

interface SessionControl {
  create(opts: { connectionId: string; title?: string; directory?: string }): Promise<{ sessionId: string }>;
  prompt(sessionId: string, text: string): Promise<void>;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function delegateWorktree(opts: {
  directory: string;
  connectionId: string;
  backend: string;
  baseUrl?: string;
  task: string;
  name?: string;
  stateDir: string;
  root?: string;
  control: SessionControl;
}): Promise<WorktreeDelegation> {
  if (machineTier(opts.backend, opts.baseUrl) === "remote") {
    throw new Error("worktree delegation requires a local backend; the current session is on a remote machine");
  }
  const added = await worktreeAdd({
    dir: opts.directory,
    name: opts.name,
    stateDir: opts.stateDir,
    root: opts.root,
  });
  let created: { sessionId: string };
  try {
    created = await opts.control.create({ connectionId: opts.connectionId, directory: added.directory });
  } catch (error) {
    throw new Error(`worktree was created at ${added.directory}, but no session could be started: ${message(error)}`);
  }
  try {
    await opts.control.prompt(created.sessionId, opts.task);
  } catch (error) {
    throw new Error(
      `worktree was created at ${added.directory} and session ${created.sessionId} was started, but the prompt failed: ${message(error)}`,
    );
  }
  return { ...added, sessionId: created.sessionId };
}
