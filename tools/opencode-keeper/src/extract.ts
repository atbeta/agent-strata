/** Text worth searching, pulled out of a 1.x part JSON blob. */
export function partText(data: unknown): { role: string; body: string } {
  if (!data || typeof data !== "object") return { role: "", body: "" }
  const record = data as Record<string, unknown>
  const role = typeof record.type === "string" ? record.type : ""
  const chunks: string[] = []
  if (typeof record.text === "string" && record.text.trim()) chunks.push(record.text)
  if (typeof record.tool === "string" && record.tool.trim()) chunks.push(record.tool)
  const state = record.state
  if (state && typeof state === "object") {
    const output = (state as { output?: unknown }).output
    if (typeof output === "string" && output.trim()) chunks.push(output)
  }
  return { role, body: chunks.join("\n") }
}

/** Role stored on the message JSON, when 1.x put it there. */
export function messageRole(data: unknown): string {
  if (!data || typeof data !== "object") return ""
  const role = (data as { role?: unknown }).role
  return typeof role === "string" ? role : ""
}
