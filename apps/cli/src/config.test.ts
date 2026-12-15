import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { assert, describe, expect, it } from "@effect/vitest"
import { Effect, Fiber } from "effect"
import { afterEach, beforeEach, vi } from "vite-plus/test"

import {
  CredentialManagers,
  resolveSessionEffect,
  saveSessionEffect,
} from "./config.js"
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

function run<A, E>(
  effect: Effect.Effect<A, E>,
  managers: ReadonlyArray<CredentialManager>
): Promise<A> {
  return Effect.runPromise(
    effect.pipe(Effect.provideService(CredentialManagers, managers))
  )
}

describe("CLI credential persistence", () => {
  it("stores profile secrets outside the config file", async () => {
    const manager = memoryCredentialManager()
    const saved = await run(
      saveSessionEffect({
        profile: "workstation",
        token: "kiln_cli_external_secret",
        url: "https://kiln.example.test",
      }),
      [manager]
    )

    assert.isTrue(saved.protected)
    assert.strictEqual(saved.credentialManager, manager.id)
    const encoded = await readFile(path, "utf8")
    assert.notInclude(encoded, "kiln_cli_external_secret")
    assert.include(encoded, '"kind": "external"')
    assert.include(encoded, `"manager": "${manager.id}"`)

    const session = await run(resolveSessionEffect({}), [manager])
    assert.strictEqual(session.token, "kiln_cli_external_secret")
    assert.strictEqual(session.profile, "workstation")
  })

  it("does not write a file fallback when credential storage is interrupted", async () => {
    let markStarted: () => void = () => undefined
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    let storeSignal: AbortSignal | undefined
    const interrupted: CredentialManager = {
      id: "interrupted",
      label: "Interrupted manager",
      deletePassword: async () => false,
      getPassword: async () => null,
      setPassword: async (_account, _password, signal) => {
        storeSignal = signal
        markStarted()
        await new Promise<never>((_resolvePromise, rejectPromise) => {
          if (signal?.aborted) {
            rejectPromise(signal.reason)
            return
          }
          signal?.addEventListener(
            "abort",
            () => rejectPromise(signal.reason),
            { once: true }
          )
        })
      },
    }
    const fiber = Effect.runFork(
      saveSessionEffect({
        profile: "interrupted",
        token: "kiln_cli_interrupted_secret",
        url: "https://kiln.example.test",
      }).pipe(Effect.provideService(CredentialManagers, [interrupted]))
    )
    await started
    await Effect.runPromise(Fiber.interrupt(fiber))

    assert.isTrue(storeSignal?.aborted ?? false)
    await expect(readFile(path, "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("uses an owner-only file fallback during explicit session save", async () => {
    const saved = await run(
      saveSessionEffect({
        profile: "fallback",
        token: "kiln_cli_file_secret",
        url: "https://kiln.example.test",
      }),
      [failingCredentialManager()]
    )

    assert.isFalse(saved.protected)
    assert.strictEqual(saved.fallbackReason, "manager-failed")
    assert.strictEqual(saved.credentialManagerLabel, "Failing manager")
    const encoded = await readFile(path, "utf8")
    assert.include(encoded, "kiln_cli_file_secret")
    assert.include(encoded, '"kind": "file"')
    assert.strictEqual((await stat(path)).mode & 0o777, 0o600)
  })
})

describe("a profile signed in to another Hearth", () => {
  it("keeps its URL and credential together if the config can't be written", async () => {
    const keychain = fakeKeychain()
    const managers = [keychain.manager]
    const signIn = (url: string, token: string) =>
      run(saveSessionEffect({ profile: "work", token, url }), managers)
    const signedIn = () => run(resolveSessionEffect({}), managers)
    // Saved before credentials were stored by their Hearth, under the
    // config and profile alone.
    const earlier = `profile-${createHash("sha256")
      .update(path)
      .update("\0")
      .update("work")
      .digest("hex")}`
    keychain.entries.set(earlier, "kiln_cli_first")
    await writeFile(
      path,
      JSON.stringify({
        activeProfile: "work",
        profiles: {
          work: {
            credential: {
              account: earlier,
              kind: "external",
              manager: keychain.manager.id,
            },
            url: "https://first.example.test",
          },
        },
        version: 2,
      })
    )
    assert.deepInclude(await signedIn(), {
      token: "kiln_cli_first",
      url: "https://first.example.test",
    })

    // The new credential is stored, then the config can't be written.
    const blocked = `${path}.tmp-${process.pid}`
    await mkdir(blocked)
    await expect(
      signIn("https://second.example.test", "kiln_cli_second")
    ).rejects.toMatchObject({ code: "config_write_failed" })
    assert.deepInclude(await signedIn(), {
      token: "kiln_cli_first",
      url: "https://first.example.test",
    })

    await rm(blocked, { recursive: true })
    await signIn("https://second.example.test", "kiln_cli_second")
    assert.deepInclude(await signedIn(), {
      token: "kiln_cli_second",
      url: "https://second.example.test",
    })
    // The first Hearth's credential is gone once nothing names it.
    assert.deepStrictEqual([...keychain.entries.values()], ["kiln_cli_second"])
  })
})

describe("a profile saved in the older shape", () => {
  it("is migrated only if no other kiln signed it in meanwhile", async () => {
    const keychain = memoryCredentialManager()
    // Another kiln signs the profile in to another Hearth while this one
    // stores the migrated credential.
    let signedInMeanwhile = false
    const migrating: CredentialManager = {
      ...keychain,
      setPassword: async (account, password) => {
        await keychain.setPassword(account, password)
        if (signedInMeanwhile) return
        signedInMeanwhile = true
        await run(
          saveSessionEffect({
            profile: "work",
            token: "kiln_cli_second",
            url: "https://second.example.test",
          }),
          [keychain]
        )
      },
    }
    await writeFile(
      path,
      JSON.stringify({
        activeProfile: "work",
        profiles: {
          work: { token: "kiln_cli_first", url: "https://first.example.test" },
        },
        version: 1,
      })
    )

    const read = await run(resolveSessionEffect({}), [migrating])
    assert.deepInclude(read, {
      token: "kiln_cli_first",
      url: "https://first.example.test",
    })
    assert.isTrue(signedInMeanwhile)
    assert.deepInclude(await run(resolveSessionEffect({}), [keychain]), {
      token: "kiln_cli_second",
      url: "https://second.example.test",
    })
  })
})

// The macOS Keychain as the CLI drives it, a child process it writes a
// request to, standing in for the real one.
function fakeKeychain() {
  const entries = new Map<string, string>()
  const respond = async (command: CredentialCommand) => {
    const input = JSON.parse(command.input ?? "{}")
    const answer =
      input.operation === "set"
        ? (entries.set(input.account, input.password), { stored: true })
        : input.operation === "get"
          ? { password: entries.get(input.account) ?? null }
          : { deleted: entries.delete(input.account) }
    return { exitCode: 0, stderr: "", stdout: `${JSON.stringify(answer)}\n` }
  }
  const [manager] = credentialManagersForPlatform("darwin", respond)
  return { entries, manager: manager as CredentialManager }
}

function memoryCredentialManager(): CredentialManager & {
  passwords: Map<string, string>
} {
  const passwords = new Map<string, string>()
  return {
    id: "memory-v1",
    label: "Memory credential manager",
    passwords,
    deletePassword: async (account) => passwords.delete(account),
    getPassword: async (account) => passwords.get(account) ?? null,
    setPassword: async (account, password) => {
      passwords.set(account, password)
    },
  }
}

function failingCredentialManager(): CredentialManager {
  return {
    id: "failing",
    label: "Failing manager",
    deletePassword: async () => false,
    getPassword: async () => null,
    setPassword: async () => {
      throw new Error("unavailable")
    },
  }
}
