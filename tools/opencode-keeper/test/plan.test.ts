import { describe, expect, test } from "bun:test"
import { buildPlan, revertMessageId, type MessageRow, type SessionRow } from "../src/plan"

const NOW = Date.parse("2026-12-15T00:00:00Z")
const DAY = 24 * 60 * 60 * 1000

function session(partial: Partial<SessionRow> & Pick<SessionRow, "id">): SessionRow {
  return {
    parentId: null,
    title: partial.id,
    directory: "/repo",
    revertMessageId: null,
    hasLiveSideRows: false,
    ...partial,
  }
}

function message(partial: Partial<MessageRow> & Pick<MessageRow, "id" | "sessionId">): MessageRow {
  return { timeCreated: NOW, bytes: 10, ...partial }
}

describe("archive plan", () => {
  test("a recent message stays and an older one is archived with its session when nothing live remains", () => {
    const plan = buildPlan({
      now: NOW,
      keepDays: 30,
      sessions: [session({ id: "old" }), session({ id: "fresh" })],
      messages: [
        message({ id: "m-old", sessionId: "old", timeCreated: NOW - 40 * DAY, bytes: 100 }),
        message({ id: "m-new", sessionId: "fresh", timeCreated: NOW - 2 * DAY, bytes: 20 }),
      ],
    })
    expect(plan.archiveMessages).toBe(1)
    expect(plan.keepMessages).toBe(1)
    expect(plan.sessions.find((row) => row.id === "old")?.sessionAction).toBe("archive")
    expect(plan.sessions.find((row) => row.id === "fresh")?.sessionAction).toBe("stay")
    expect(plan.archiveBytes).toBe(100)
  })

  test("a revert target stays even when it is older than the window", () => {
    const plan = buildPlan({
      now: NOW,
      keepDays: 30,
      sessions: [session({ id: "s", revertMessageId: "pinned" })],
      messages: [
        message({ id: "pinned", sessionId: "s", timeCreated: NOW - 90 * DAY }),
        message({ id: "ancient", sessionId: "s", timeCreated: NOW - 80 * DAY }),
      ],
    })
    const pinned = plan.messages.find((row) => row.id === "pinned")
    expect(pinned?.action).toBe("keep")
    expect(pinned?.reason).toBe("回滚点还指向这条消息")
    expect(plan.messages.find((row) => row.id === "ancient")?.action).toBe("archive")
    expect(plan.sessions[0]?.sessionAction).toBe("stay")
    expect(plan.sessions[0]?.notes).toContain("有一条消息被回滚点钉住")
  })

  test("a parent row stays while a child session still has a recent message", () => {
    const plan = buildPlan({
      now: NOW,
      keepDays: 30,
      sessions: [
        session({ id: "parent" }),
        session({ id: "child", parentId: "parent" }),
      ],
      messages: [
        message({ id: "old", sessionId: "parent", timeCreated: NOW - 60 * DAY }),
        message({ id: "new", sessionId: "child", timeCreated: NOW - 1 * DAY }),
      ],
    })
    expect(plan.messages.find((row) => row.id === "old")?.action).toBe("archive")
    expect(plan.sessions.find((row) => row.id === "parent")?.sessionAction).toBe("stay")
    expect(plan.sessions.find((row) => row.id === "parent")?.notes).toContain("会话行留下，因为还有更近的子会话")
    expect(plan.sessions.find((row) => row.id === "child")?.sessionAction).toBe("stay")
  })

  test("a message without a timestamp stays", () => {
    const plan = buildPlan({
      now: NOW,
      keepDays: 30,
      sessions: [session({ id: "s" })],
      messages: [message({ id: "m", sessionId: "s", timeCreated: null })],
    })
    expect(plan.messages[0]?.action).toBe("keep")
    expect(plan.sessions[0]?.sessionAction).toBe("stay")
  })

  test("revert JSON uses messageID", () => {
    expect(revertMessageId({ messageID: "m1" })).toBe("m1")
    expect(revertMessageId(null)).toBeNull()
  })
})
