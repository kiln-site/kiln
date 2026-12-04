import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

const tsrs = fileURLToPath(
  new URL("bin/tsrs", import.meta.resolve("tsrs/package.json"))
)
const result = spawnSync(
  process.execPath,
  [tsrs, "--noEmit", "--checkers", "2"],
  { stdio: "inherit" }
)

if (result.error) console.error(result.error.message)
if (result.signal) process.kill(process.pid, result.signal)
process.exitCode = result.status ?? 1
