import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

// @effect/tsgo runs its Effect-patched build of the installed tsrs version.
const effectTsgo = fileURLToPath(
  new URL(
    "dist/effect-tsgo.cjs",
    import.meta.resolve("@effect/tsgo/package.json")
  )
)
const result = spawnSync(
  process.execPath,
  [effectTsgo, "tsrs", "--noEmit", "--checkers", "2"],
  { stdio: "inherit" }
)

if (result.error) console.error(result.error.message)
if (result.signal) process.kill(process.pid, result.signal)
process.exitCode = result.status ?? 1
