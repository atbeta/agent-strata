import { describe, expect, test } from "bun:test";
import { agentForComposer } from "./agent-preference";

const agents = [{ name: "build" }, { name: "plan" }];

describe("what the agent picker shows", () => {
  test("a session that names an agent keeps it", () => {
    expect(agentForComposer({ touched: false, ready: true, inherited: "plan", agents })).toBe("plan");
  });

  test("a session with none of its own takes the default", () => {
    expect(agentForComposer({ touched: false, ready: true, inherited: undefined, agents })).toBe("build");
  });

  test("the reader's own pick stands until the session agrees", () => {
    expect(agentForComposer({ touched: true, ready: true, inherited: "build", agents })).toBeUndefined();
  });

  test("a subagent is not something the reader picks", () => {
    const withSubagent = [...agents, { name: "helper", mode: "subagent" }];
    expect(agentForComposer({ touched: false, ready: true, inherited: "helper", agents: withSubagent })).toBe(
      "build",
    );
  });

  test("a session whose view has not arrived yet still shows the default", () => {
    expect(agentForComposer({ touched: false, ready: false, inherited: undefined, agents })).toBe("build");
  });

  test("an agent the session names that this session cannot use is not offered", () => {
    expect(agentForComposer({ touched: false, ready: true, inherited: "other", agents })).toBe("build");
  });
});
