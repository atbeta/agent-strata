/** One session row from an OpenCode 1.x `session` table. */
export type SessionRow = {
  id: string
  parentId: string | null
  title: string
  directory: string
  /** Message id named by `session.revert`, when the JSON carries one. */
  revertMessageId: string | null
  /** todo / inbox / context rows still hang off this session. */
  hasLiveSideRows: boolean
}

/** One `message` row. `bytes` is the message JSON plus its parts. */
export type MessageRow = {
  id: string
  sessionId: string
  timeCreated: number | null
  bytes: number
}

export type MessageDecision = {
  id: string
  sessionId: string
  action: "keep" | "archive"
  reason: string
  bytes: number
}

export type SessionDecision = {
  id: string
  title: string
  directory: string
  keepMessages: number
  archiveMessages: number
  keepBytes: number
  archiveBytes: number
  /** The session row itself. Stays when anything live still points at it. */
  sessionAction: "stay" | "archive"
  notes: string[]
}

export type ArchivePlan = {
  cutoff: number
  messages: MessageDecision[]
  sessions: SessionDecision[]
  keepMessages: number
  archiveMessages: number
  keepBytes: number
  archiveBytes: number
}

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * Which 1.x messages leave the live database.
 *
 * A message moves only with every part that belongs to it (the caller deletes
 * by message id). A message stays when it is inside the window, has no
 * timestamp, or is the session's revert target. A session row stays while any
 * of its messages stay, a descendant session stays, or a live side table still
 * references it. `parent_id` is not a foreign key, so a parent row cannot
 * disappear out from under a child that is still in the live database.
 */
export function buildPlan(input: {
  sessions: readonly SessionRow[]
  messages: readonly MessageRow[]
  now: number
  keepDays: number
}): ArchivePlan {
  const cutoff = input.now - input.keepDays * DAY_MS
  const revertTargets = new Set(
    input.sessions.flatMap((session) => (session.revertMessageId ? [session.revertMessageId] : [])),
  )
  const messages: MessageDecision[] = input.messages.map((message) => {
    if (message.timeCreated == null) {
      return decision(message, "keep", "没有创建时间，留在原库")
    }
    if (revertTargets.has(message.id)) {
      return decision(message, "keep", "回滚点还指向这条消息")
    }
    if (message.timeCreated >= cutoff) {
      return decision(message, "keep", "在保留窗口内")
    }
    return decision(message, "archive", "早于保留窗口")
  })

  const bySession = new Map<string, MessageDecision[]>()
  for (const message of messages) {
    const list = bySession.get(message.sessionId) ?? []
    list.push(message)
    bySession.set(message.sessionId, list)
  }
  const keepsMessage = new Set(
    messages.filter((message) => message.action === "keep").map((message) => message.sessionId),
  )
  const children = new Map<string, string[]>()
  for (const session of input.sessions) {
    if (!session.parentId) continue
    const list = children.get(session.parentId) ?? []
    list.push(session.id)
    children.set(session.parentId, list)
  }
  const live = new Set<string>()
  const visit = (id: string, seen: Set<string>): boolean => {
    if (live.has(id)) return true
    if (seen.has(id)) return false
    seen.add(id)
    let isLive = keepsMessage.has(id)
    for (const child of children.get(id) ?? []) isLive = visit(child, seen) || isLive
    if (isLive) live.add(id)
    return isLive
  }
  for (const session of input.sessions) visit(session.id, new Set())

  const sessions: SessionDecision[] = input.sessions.map((session) => {
    const rows = bySession.get(session.id) ?? []
    const keep = rows.filter((row) => row.action === "keep")
    const archived = rows.filter((row) => row.action === "archive")
    const notes: string[] = []
    const descendantLives = (children.get(session.id) ?? []).some((child) => live.has(child))
    let sessionAction: SessionDecision["sessionAction"] = "archive"
    if (keep.length > 0) {
      sessionAction = "stay"
    } else if (descendantLives) {
      sessionAction = "stay"
      notes.push("会话行留下，因为还有更近的子会话")
    } else if (session.hasLiveSideRows) {
      sessionAction = "stay"
      notes.push("会话行留下，因为待办或当前上下文还在")
    } else if (rows.length === 0) {
      sessionAction = "stay"
      notes.push("会话没有消息，不移动")
    }
    if (keep.some((row) => row.reason === "回滚点还指向这条消息")) {
      notes.push("有一条消息被回滚点钉住")
    }
    return {
      id: session.id,
      title: session.title,
      directory: session.directory,
      keepMessages: keep.length,
      archiveMessages: archived.length,
      keepBytes: sum(keep),
      archiveBytes: sum(archived),
      sessionAction,
      notes,
    }
  })

  return {
    cutoff,
    messages,
    sessions,
    keepMessages: messages.filter((message) => message.action === "keep").length,
    archiveMessages: messages.filter((message) => message.action === "archive").length,
    keepBytes: sum(messages.filter((message) => message.action === "keep")),
    archiveBytes: sum(messages.filter((message) => message.action === "archive")),
  }
}

/** `session.revert` is JSON. 1.x stores the target as `messageID`. */
export function revertMessageId(revert: unknown): string | null {
  if (!revert || typeof revert !== "object") return null
  const record = revert as { messageID?: unknown; messageId?: unknown }
  if (typeof record.messageID === "string" && record.messageID) return record.messageID
  if (typeof record.messageId === "string" && record.messageId) return record.messageId
  return null
}

function decision(message: MessageRow, action: MessageDecision["action"], reason: string): MessageDecision {
  return { id: message.id, sessionId: message.sessionId, action, reason, bytes: message.bytes }
}

function sum(rows: readonly { bytes: number }[]): number {
  return rows.reduce((total, row) => total + row.bytes, 0)
}
