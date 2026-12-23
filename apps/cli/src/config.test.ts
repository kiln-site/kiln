import { mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { afterEach, beforeEach, vi } from "vite-plus/test"

import { CredentialManagers, saveSessionEffect } from "./config.js"
import {
  credentialManagersForPlatform,
  type CredentialCommand,
  type CredentialManager,
} from "./credential-store.js"

let directory = ""
let path = ""

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "kiln-cli-config-test-"))
  path = join(directory, "config.json")
  vi.stubEnv("KILN_CONFIG", path)
  // Keep the developer's own session out of the tests.
  vi.stubEnv("KILN_TOKEN", "")
  vi.stubEnv("KILN_URL", "")
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(directory, { force: true, recursive: true })
})

const save = (managers: ReadonlyArray<CredentialManager>) =>
  Effect.runPromise(
    saveSessionEffect({
      profile: "workstation",
      token: "kiln_cli_secret",
      url: "https://kiln.example.test",
    }).pipe(Effect.provideService(CredentialManagers, managers))
  )

describe("CLI credential persistence", () => {
  for (const platform of ["darwin", "win32"] as const) {
    it(`${platform}: hands the secret to the OS store on stdin, and to nothing else`, async () => {
      const commands: Array<CredentialCommand> = []
      const saved = await save(
        credentialManagersForPlatform(platform, async (command) => {
          commands.push(command)
          return { exitCode: 0, stderr: "", stdout: '{"stored":true}\n' }
        })
      )

      assert.isTrue(saved.protected)
      assert.notInclude(await readFile(path, "utf8"), "kiln_cli_secret")
      assert.isTrue(
        commands.some(({ input }) => input?.includes("kiln_cli_secret"))
      )
      for (const command of commands) {
        // An absolute system path cannot be hijacked through PATH.
        assert.match(
          command.executable,
          platform === "darwin"
            ? /^\/usr\/bin\/osascript$/u
            : /\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/u
        )
        // Anyone on the machine can read a process's arguments.
        assert.notInclude(command.arguments.join(" "), "kiln_cli_secret")
      }
    })
  }

  it("falls back to a file only its owner can read", async () => {
    const saved = await save([
      {
        id: "failing",
        label: "Failing manager",
        deletePassword: async () => false,
        getPassword: async () => null,
        setPassword: async () => {
          throw new Error("unavailable")
        },
      },
    ])

    assert.isFalse(saved.protected)
    assert.include(await readFile(path, "utf8"), "kiln_cli_secret")
    assert.strictEqual((await stat(path)).mode & 0o777, 0o600)
  })
})
