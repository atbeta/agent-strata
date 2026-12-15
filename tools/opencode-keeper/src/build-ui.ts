import { mkdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { page } from "./page"

const target = join(import.meta.dir, "..", "ui", "index.html")
mkdirSync(dirname(target), { recursive: true })
await Bun.write(target, page(""))
console.log(target)
