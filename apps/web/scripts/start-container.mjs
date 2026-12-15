import { spawn } from "node:child_process"
import { resolve } from "node:path"

import { parseSecretKeyring } from "../keyring.mjs"

process.env.NODE_ENV = "production"
process.env.KILN_URL ||= "http://localhost:3000"
parseSecretKeyring(process.env.BETTER_AUTH_SECRETS)

// Cap V8's young generation at 16 MiB per semi-space. Uncapped, its new space
// commits 128 MiB while using at most about 47 MiB; capped, minor collections
// are expected to run a few times more often at similar pauses, so GC stays
// cheap.
const server = spawn(
  process.execPath,
  ["--max-semi-space-size=16", resolve("scripts/serve.mjs")],
  {
    env: process.env,
    stdio: "inherit",
  }
)

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => server.kill(signal))
}

server.once("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal)
  else process.exit(code ?? 1)
})
