import { archiveDatabase, backupDatabase, inspectDatabase, readSession, searchArchive, vacuumDatabase } from "./store"

const command = process.argv[2]
const raw = await Bun.stdin.text()
const input = (raw.trim() ? JSON.parse(raw) : {}) as {
  path?: string
  days?: number
  q?: string
  sessionId?: string
}

try {
  const path = input.path ?? ""
  const days = input.days && input.days > 0 ? input.days : 30
  let result: unknown
  if (command === "inspect") result = inspectDatabase(path, Date.now(), days)
  else if (command === "archive") result = archiveDatabase(path, Date.now(), days)
  else if (command === "vacuum") {
    const backup = backupDatabase(path, Date.now())
    result = { backup, ...vacuumDatabase(path) }
  }   else if (command === "search") result = { hits: searchArchive(archiveOf(path), input.q ?? "") }
  else if (command === "read") result = readSession(path, input.sessionId ?? "", Date.now(), days)
  else throw new Error(`未知命令 ${command ?? ""}`)
  console.log(JSON.stringify(result))
} catch (error) {
  console.error(error instanceof Error ? error.message : "失败")
  process.exit(1)
}

function archiveOf(path: string): string {
  if (path.endsWith(".db")) return `${path.slice(0, -3)}-archive.db`
  return `${path}-archive.db`
}
