import { spawn } from "node:child_process"
import { EventEmitter } from "node:events"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough, Readable } from "node:stream"

import { afterAll, afterEach, describe, expect, it, vi } from "vite-plus/test"

import {
  createResticDriver,
  type ResticDriverLocation,
  type ResticSpawn,
} from "./restic.js"
import { RelayBackupError } from "./effect/errors.js"

const testDirectory = mkdtempSync(join(tmpdir(), "kiln-restic-"))
const s3Location: ResticDriverLocation = {
  kind: "s3",
  repositoryId: "66666666-6666-4666-8666-666666666666",
}

afterEach(() => {
  vi.unstubAllEnvs()
})

afterAll(() => {
  rmSync(testDirectory, { force: true, recursive: true })
})

describe("restic S3 driver", () => {
  it("sanitizes the restic environment and keeps secrets out of argv", async () => {
    vi.stubEnv("AWS_SESSION_TOKEN", "leaked-session")
    vi.stubEnv("HTTPS_PROXY", "http://evil.example:8080")
    const { processes, spawn } = fakeRestic((restic) => restic.respond({}))
    await createResticDriver({ spawn }).forget({
      location: s3Location,
      password: "repo-secret",
      signal: new AbortController().signal,
      snapshotId: "abcdef12",
    })
    const call = processes[0]
    expect(call).toBeDefined()
    if (!call) return
    expect(call.env.AWS_SESSION_TOKEN).toBeUndefined()
    expect(call.env.HTTPS_PROXY).toBeUndefined()
    expect(call.env.RESTIC_PASSWORD).toBe("repo-secret")
    expect(call.args.join(" ")).not.toContain("repo-secret")
  })

  it("redacts repository secrets from restic stderr", async () => {
    const { spawn } = fakeRestic((restic) =>
      restic.respond({
        exitCode: 1,
        stderr: `Fatal: could not open ${restic.env.RESTIC_REPOSITORY} with repo-secret`,
      })
    )
    const failure = await createResticDriver({ spawn })
      .backup({
        location: s3Location,
        password: "repo-secret",
        signal: new AbortController().signal,
        source: { cwd: testDirectory, excludes: [], paths: ["instance"] },
        tags: ["task:1"],
      })
      .then(
        () => null,
        (cause: unknown) => cause
      )
    expect(failure).toBeInstanceOf(RelayBackupError)
    const reason = failure instanceof RelayBackupError ? failure.reason : ""
    expect(reason).toBe("Fatal: could not open the bucket with [redacted]")
  })
})

// restic saves what it was given once its input ends, whole or not, so a dump
// cut short must never look like one that ended.
it("keeps nothing of a stream that fails partway", async () => {
  const snapshot = join(testDirectory, "broken")
  const script = `
    process.stdin.resume()
    process.stdin.on("end", () => {
      require("node:fs").writeFileSync(${JSON.stringify(snapshot)}, "")
      console.log(JSON.stringify({ message_type: "summary", snapshot_id: "abcdef12", total_bytes_processed: 1 }))
    })`
  const backup = createResticDriver({
    spawn: (_command, _args, options) =>
      spawn(process.execPath, ["-e", script], options),
  }).backup({
    location: { kind: "local", path: testDirectory },
    password: "repo-secret",
    signal: new AbortController().signal,
    source: {
      filename: "database.sql",
      open: () =>
        Readable.from(
          (async function* () {
            yield "-- dump\n"
            throw new Error("the dump was cut short")
          })()
        ),
    },
    tags: ["task:1"],
  })

  await expect(backup).rejects.toThrow("the dump was cut short")
  expect(existsSync(snapshot)).toBe(false)
})

/** A fake restic process at the child-process boundary. */
class FakeResticProcess {
  readonly child: ReturnType<ResticSpawn>
  readonly stderr = new PassThrough()
  readonly stdout = new PassThrough()

  constructor(
    readonly args: ReadonlyArray<string>,
    readonly env: NodeJS.ProcessEnv
  ) {
    this.child = Object.assign(new EventEmitter(), {
      kill: () => true,
      stderr: this.stderr,
      stdin: new PassThrough(),
      stdout: this.stdout,
    }) as unknown as ReturnType<ResticSpawn>
  }

  respond(output: { exitCode?: number; stderr?: string }): void {
    queueMicrotask(() => {
      this.stdout.end()
      this.stderr.end(output.stderr ?? "")
      this.child.emit("close", output.exitCode ?? 0)
    })
  }
}

function fakeRestic(behaviour: (restic: FakeResticProcess) => void): {
  processes: Array<FakeResticProcess>
  spawn: ResticSpawn
} {
  const processes: Array<FakeResticProcess> = []
  return {
    processes,
    spawn: (_command, args, options) => {
      const restic = new FakeResticProcess([...args], { ...options.env })
      processes.push(restic)
      behaviour(restic)
      return restic.child
    },
  }
}
