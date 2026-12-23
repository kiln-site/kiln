import { spawn, spawnSync } from "node:child_process"
import {
  closeSync,
  createReadStream,
  mkdirSync,
  openSync,
  readFileSync,
} from "node:fs"
import { resolve } from "node:path"
import { pipeline } from "node:stream/promises"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("..", import.meta.url))
const logs = resolve(root, "artifacts/verify")
const [stage = "all", ...arguments_] = process.argv.slice(2)

const stages = {
  static() {
    vp("run", "typecheck")
    vp("check")
  },
  tests() {
    // Exclude the root test script, which would run every package again.
    // Hearth's part here is its tests that need no database.
    vp("run", "--filter", "!kiln", "test")
    vp("test", "run")
  },
  hearth() {
    if (process.env.KILN_TEST_MYSQL !== "1") {
      if (process.env.CI) {
        console.error(
          "Hearth verification requires KILN_TEST_MYSQL=1 and DB_*."
        )
        process.exit(1)
      }
      // The dev helper resolves this worktree's MySQL settings, then calls
      // this stage again with KILN_TEST_MYSQL=1. Never silently skip MySQL.
      run(process.execPath, [
        resolve(root, "scripts/dev-docker.mjs"),
        "test",
        ...arguments_,
      ])
      return
    }
    // Alone, the real-MySQL suites; given test paths or options, what they
    // name, whichever kind of test that is.
    run(
      process.execPath,
      [
        vitePlus(),
        "test",
        "run",
        ...(arguments_.length > 0 ? arguments_ : ["--project", "mysql"]),
      ],
      resolve(root, "apps/web")
    )
  },
  async build() {
    mkdirSync(logs, { recursive: true })
    const log = resolve(logs, "build-output.log")
    console.log(`Build output: ${log}`)
    const output = openSync(log, "w")
    let result
    try {
      // vp can fail forwarding a long asset list to a pipe (os error 11).
      // Give it a file locally and in CI, then replay the complete output.
      result = spawnSync(process.execPath, [vitePlus(), "run", "-r", "build"], {
        cwd: root,
        stdio: ["inherit", output, output],
      })
    } finally {
      closeSync(output)
    }
    await pipeline(createReadStream(log), process.stdout, { end: false })
    checkResult(result)
    run("git", ["diff", "--exit-code", "--", "apps/web/src/routeTree.gen.ts"])
  },
}

if (stage === "--help" || stage === "-h") {
  console.log(`Usage: pnpm verify [all|static|tests|hearth|build]

Runs the same four stages as the Code checks workflow. all runs them side by
side, keeps each one's output in artifacts/verify/<stage>.log, and prints the
output of those that fail. tests runs every test that needs no database,
hearth those on real MySQL: the box's shared one, or KILN_TEST_MYSQL=1 with
DB_*.
Use pnpm verify hearth <test paths/options> for targeted Hearth tests.`)
} else if (
  (stage !== "all" && !Object.hasOwn(stages, stage)) ||
  (stage !== "hearth" && arguments_.length > 0)
) {
  console.error("Usage: pnpm verify [all|static|tests|hearth|build]")
  process.exitCode = 1
} else if (stage === "all") {
  await all()
} else {
  console.log(`\nVerifying: ${stage}`)
  await stages[stage]()
  console.log(`\nVerification passed: ${stage}`)
}

// Hearth's tests mostly wait on MySQL and take as long as the rest together,
// so they run beside them. Every stage runs even when one fails, so one run
// shows all there is to fix.
async function all() {
  mkdirSync(logs, { recursive: true })
  const failed = []
  const lane = async (names) => {
    for (const name of names) if (!(await verified(name))) failed.push(name)
  }
  await Promise.all([lane(["static", "tests", "build"]), lane(["hearth"])])
  if (failed.length > 0) {
    console.error(`\nVerification failed: ${failed.join(", ")}`)
    process.exitCode = 1
  } else {
    console.log("\nVerification passed: all")
  }
}

async function verified(name) {
  const log = resolve(logs, `${name}.log`)
  const output = openSync(log, "w")
  const started = performance.now()
  const child = spawn(
    process.execPath,
    [fileURLToPath(import.meta.url), name],
    { cwd: root, stdio: ["ignore", output, output] }
  )
  const passed = await new Promise((settle) => {
    child.once("error", () => settle(false))
    child.once("exit", (code) => settle(code === 0))
  })
  closeSync(output)
  const seconds = Math.round((performance.now() - started) / 1_000)
  if (!passed) process.stderr.write(readFileSync(log))
  console.log(`${passed ? "Passed" : "FAILED"}: ${name} (${seconds}s) ${log}`)
  return passed
}

function vitePlus() {
  return fileURLToPath(import.meta.resolve("vite-plus/bin"))
}

function vp(...args) {
  run(process.execPath, [vitePlus(), ...args])
}

function run(executable, args, cwd = root) {
  checkResult(spawnSync(executable, args, { cwd, stdio: "inherit" }))
}

function checkResult(result) {
  if (result.error) console.error(result.error.message)
  if (result.signal) process.kill(process.pid, result.signal)
  if (result.status !== 0) process.exit(result.status ?? 1)
}
