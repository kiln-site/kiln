// Run with Bun beside a compiled Relay executable (its path the first
// argument): starts the executable's database browser worker as the Relay
// does, and has it read a SQLite database and commit a write to it.
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

const executable = process.argv[2]
const path = join(mkdtempSync(join(tmpdir(), "kiln-smoke-")), "smoke.db")
const database = new DatabaseSync(path)
database.exec("CREATE TABLE players (id INTEGER PRIMARY KEY, name TEXT)")
database.close()

const worker = spawn(executable, ["database-browser-worker"], {
  serialization: "advanced",
  stdio: ["ignore", "inherit", "inherit", "pipe", "ipc"],
})
// The Relay grants every commit it's asked for that it hasn't cancelled.
worker.stdio[3].on("data", () => worker.stdio[3].write("Y"))
const ask = async (request) => {
  worker.send({ path, readOnly: false, request })
  const [response] = await once(worker, "message")
  if (!response.ok) throw new Error(`${request.action}: ${response.message}`)
  return response.result
}

const overview = await ask({ action: "overview" })
if (!JSON.stringify(overview).includes("players")) {
  throw new Error(
    `The overview has no players table: ${JSON.stringify(overview)}`
  )
}
await ask({
  action: "query",
  maxRows: 10,
  sql: "INSERT INTO players (name) VALUES ('smoke')",
})
const rows = await ask({
  action: "query",
  maxRows: 10,
  sql: "SELECT name FROM players",
})
if (!JSON.stringify(rows).includes("smoke")) {
  throw new Error(`The write didn't commit: ${JSON.stringify(rows)}`)
}
worker.disconnect()
console.log("The database browser worker read and wrote a SQLite database")
