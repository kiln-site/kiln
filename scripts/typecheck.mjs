import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

const effectTsgo = fileURLToPath(
  new URL(
    "dist/effect-tsgo.cjs",
    import.meta.resolve("@effect/tsgo/package.json")
  )
)
// Name the installed tsrs version: @effect/tsgo then runs its Effect-patched
// build of it, or fails when it has none, instead of falling back to another.
const { version } = JSON.parse(
  readFileSync(new URL(import.meta.resolve("tsrs/package.json")), "utf8")
)
const result = spawnSync(
  process.execPath,
  [effectTsgo, `tsrs@${version}`, "--noEmit", "--checkers", "2"],
  { stdio: "inherit" }
)

if (result.error) console.error(result.error.message)
if (result.signal) process.kill(process.pid, result.signal)
process.exitCode = result.status ?? 1
