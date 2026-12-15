import { page } from "./page"
import { archiveDatabase, archivePathFor, backupDatabase, inspectDatabase, searchArchive, vacuumDatabase } from "./store"

const port = Number(process.env.PORT ?? 7721)
const initialPath = process.argv[2] ?? ""

Bun.serve({
  hostname: "127.0.0.1",
  port,
  async fetch(request) {
    const url = new URL(request.url)
    try {
      if (request.method === "GET" && url.pathname === "/") {
        return html(page(initialPath))
      }
      if (request.method === "POST" && url.pathname === "/api/inspect") {
        const body = await readBody(request)
        return json(inspectDatabase(body.path, Date.now(), body.days))
      }
      if (request.method === "POST" && url.pathname === "/api/archive") {
        const body = await readBody(request)
        return json(archiveDatabase(body.path, Date.now(), body.days))
      }
      if (request.method === "POST" && url.pathname === "/api/vacuum") {
        const body = await readBody(request)
        const backup = backupDatabase(body.path, Date.now())
        const sizes = vacuumDatabase(body.path)
        return json({ backup, ...sizes })
      }
      if (request.method === "GET" && url.pathname === "/api/search") {
        const dbPath = url.searchParams.get("path") ?? ""
        const q = url.searchParams.get("q") ?? ""
        if (!dbPath) return json({ error: "缺少数据库路径" }, 400)
        return json({ hits: searchArchive(archivePathFor(dbPath), q) })
      }
      return json({ error: "没有这个地址" }, 404)
    } catch (error) {
      const message = error instanceof Error ? error.message : "读库失败"
      return json({ error: message }, 400)
    }
  },
})

console.log(`opencode-keeper listening on http://127.0.0.1:${port}`)

function html(body: string): Response {
  return new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } })
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  })
}

async function readBody(request: Request): Promise<{ path: string; days: number }> {
  const body = (await request.json()) as { path?: unknown; days?: unknown }
  if (typeof body.path !== "string" || !body.path.endsWith(".db")) {
    throw new Error("路径需要指向一个 .db 文件")
  }
  const days = typeof body.days === "number" && body.days > 0 ? body.days : 30
  return { path: body.path, days }
}
