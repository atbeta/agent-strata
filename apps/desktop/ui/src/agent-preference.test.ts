import { describe, expect, test } from "bun:test";
import { agentForComposer, agentInherited } from "./agent-preference";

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

  test("a session whose view has not arrived yet is left alone", () => {
    // The first agent is build. Filling it in before the view lands is what
    // sent build for a session that was on plan.
    expect(agentForComposer({ touched: false, ready: false, inherited: "plan", agents })).toBeUndefined();
  });

  test("an agent the session names that this session cannot use is not offered", () => {
    expect(agentForComposer({ touched: false, ready: true, inherited: "other", agents })).toBe("build");
  });
});

describe("which agent a session is using", () => {
  const withSubagent = [...agents, { name: "helper", mode: "subagent" as const }];

  test("the session's own agent wins over a later subagent reply", () => {
    expect(
      agentInherited({ sessionAgent: "plan", replyAgents: ["plan", "helper"], agents: withSubagent }),
    ).toBe("plan");
  });

  test("a subagent reply falls back to the last primary one", () => {
    expect(
      agentInherited({ sessionAgent: "helper", replyAgents: ["plan", "helper"], agents: withSubagent }),
    ).toBe("plan");
  });

  test("a session with only a subagent has nothing to offer", () => {
    expect(agentInherited({ replyAgents: ["helper"], agents: withSubagent })).toBeUndefined();
  });

  test("a session agent that can be picked does not read replies", () => {
    let reads = 0;
    const repliesNewestFirst = {
      *[Symbol.iterator]() {
        reads += 1;
        yield "build";
      },
    };
    expect(
      agentInherited({ sessionAgent: "plan", repliesNewestFirst, agents: withSubagent }),
    ).toBe("plan");
    expect(reads).toBe(0);
  });

  test("the newest primary reply stops the walk", () => {
    let reads = 0;
    const repliesNewestFirst = {
      *[Symbol.iterator]() {
        reads += 1;
        yield "helper";
        reads += 1;
        yield "plan";
        reads += 1;
        yield "build";
      },
    };
    expect(agentInherited({ repliesNewestFirst, agents: withSubagent })).toBe("plan");
    expect(reads).toBe(2);
  });
});
