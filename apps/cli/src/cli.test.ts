import { once } from "node:events"
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Layer, Sink, Stdio, Stream } from "effect"
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientResponse,
  type HttpClientRequest,
} from "effect/http"
import { afterEach, beforeEach, vi } from "vite-plus/test"

import { runCli } from "./cli.js"

// The local filesystem, as it is unless a test makes it one without hard
// links, one where closing a new file fails, or one where another program
// saves a file just before a name is taken.
const filesystem = vi.hoisted(() => ({
  beforeRename: null as null | ((to: string) => Promise<void>),
  failClose: false,
  noHardLinks: false,
}))
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>()
  return {
    ...real,
    link: (...args: Parameters<typeof real.link>) =>
      filesystem.noHardLinks
        ? Promise.reject(
            Object.assign(new Error("operation not supported"), {
              code: "ENOTSUP",
            })
          )
        : real.link(...args),
    open: async (...args: Parameters<typeof real.open>) => {
      const file = await real.open(...args)
      if (filesystem.failClose && args[1] === "wx") {
        const close = file.close.bind(file)
        file.close = async () => {
          await close()
          throw Object.assign(new Error("i/o error"), { code: "EIO" })
        }
      }
      return file
    },
    rename: async (...args: Parameters<typeof real.rename>) => {
      await filesystem.beforeRename?.(String(args[1]))
      return real.rename(...args)
    },
  }
})

// The CLI's contract with scripts: how it exits, what `--json` prints, what
// it refuses before asking Hearth anything, and where the credential goes.
// Each runs the real command line against a stand-in for Hearth's network.

const TOKEN = "kiln_cli_secret-token-for-tests"
const HEARTH = "https://hearth.example.test"

let directory: string

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "kiln-cli-"))
  vi.stubEnv("KILN_CONFIG", join(directory, "config.json"))
  vi.stubEnv("KILN_TOKEN", "")
  vi.stubEnv("KILN_URL", "")
})

afterEach(async () => {
  vi.unstubAllEnvs()
  filesystem.beforeRename = null
  filesystem.failClose = false
  filesystem.noHardLinks = false
  await rm(directory, { force: true, recursive: true })
})

type Answer =
  | {
      readonly status: number
      readonly body: unknown
      readonly headers?: Record<string, string>
      // Sent as it is rather than as JSON.
      readonly raw?: boolean
    }
  | { readonly unreachable: true }
  // The answer starts, then its body breaks off.
  | { readonly breaks: true }

/**
 * Runs `kiln <args>` against Hearth answering `answer`, or each request as
 * `answer` says, with `stdin` on standard input.
 */
const kiln = (
  args: ReadonlyArray<string>,
  answers: Answer | ((request: HttpClientRequest.HttpClientRequest) => Answer),
  stdin = "",
  terminal = false
) =>
  Effect.gen(function* () {
    const requests: Array<HttpClientRequest.HttpClientRequest> = []
    const http = HttpClient.make((request) => {
      requests.push(request)
      const answer = typeof answers === "function" ? answers(request) : answers
      if ("unreachable" in answer) {
        // As some transports word it, address and all.
        return Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({
              request,
              cause: new Error(
                `request to ${request.url} failed: ECONNREFUSED`
              ),
            }),
          })
        )
      }
      if ("breaks" in answer) {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("partial"))
            controller.error(new Error("socket hang up"))
          },
        })
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(body, { status: 200 })
          )
        )
      }
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(
            answer.raw ? (answer.body as string) : JSON.stringify(answer.body),
            {
              status: answer.status,
              headers: answer.headers ?? {
                "content-type": "application/json",
              },
            }
          )
        )
      )
    })
    return {
      ...(yield* run(
        args,
        Layer.succeed(HttpClient.HttpClient, http),
        stdin,
        terminal
      )),
      requests,
    }
  })

/**
 * Runs `kiln <args>` on `http`, with `stdin` on standard input, which is a
 * terminal when `terminal` is.
 */
const run = (
  args: ReadonlyArray<string>,
  http: Layer.Layer<HttpClient.HttpClient>,
  stdin = "",
  terminal = false
) =>
  Effect.gen(function* () {
    const stdout: Array<string> = []
    const stderr: Array<string> = []
    const decoder = new TextDecoder()
    const collect = (into: Array<string>) => () =>
      Sink.forEach((chunk: string | Uint8Array) =>
        Effect.sync(() => {
          into.push(typeof chunk === "string" ? chunk : decoder.decode(chunk))
        })
      )
    const exitCode = yield* runCli.pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          Stdio.layerTest({
            args: Effect.succeed(args),
            stdin: Stream.make(new TextEncoder().encode(stdin)),
            stdout: collect(stdout),
            stderr: collect(stderr),
            stdinIsTerminal: Effect.succeed(terminal),
          }),
          http
        )
      )
    )
    return { exitCode, stdout: stdout.join(""), stderr: stderr.join("") }
  })

/** What a request carried as its body, as text. */
const bodyOf = (request: HttpClientRequest.HttpClientRequest) =>
  request.body._tag === "Uint8Array"
    ? new TextDecoder().decode(request.body.body)
    : ""

const ID = "a7c39f204bd1"
const auth = ["--url", HEARTH, "--token", TOKEN]

const whoami = {
  credential: { id: "4b0c9c4e-0a63-4e0b-9a45-1f0f2b9cbb71", mode: "read_only" },
  user: { email: "ada@example.test", id: "user-1", name: "Ada" },
}

const refusal = (tag: string, status: number) => ({
  status,
  body: {
    _tag: tag,
    message: `${tag} for the test`,
    retryable: false,
    requestId: "6f1c3f6e-3d0b-4a53-9a3e-5b8f1f2c9d10",
  },
})

describe("kiln", () => {
  for (const [tag, status, exitCode, code] of [
    ["CliUnauthenticated", 401, 3, "authentication_required"],
    ["CliForbidden", 403, 4, "forbidden"],
    ["CliNotFound", 404, 1, "not_found"],
    ["CliRelayUnavailable", 502, 1, "relay_unavailable"],
  ] as const) {
    it.effect(
      `exits ${exitCode} on ${tag}, with one JSON error on stderr`,
      () =>
        Effect.gen(function* () {
          const result = yield* kiln(
            ["whoami", "--json", "--url", HEARTH, "--token", TOKEN],
            refusal(tag, status)
          )
          assert.strictEqual(result.exitCode, exitCode)
          assert.strictEqual(result.stdout, "")
          assert.deepStrictEqual(JSON.parse(result.stderr), {
            error: {
              code,
              message: `${tag} for the test`,
              retryable: false,
              requestId: "6f1c3f6e-3d0b-4a53-9a3e-5b8f1f2c9d10",
            },
          })
        })
    )
  }

  it.effect("exits 5 when Hearth can't be reached", () =>
    Effect.gen(function* () {
      const result = yield* kiln(
        ["list", "--json", "--url", HEARTH, "--token", TOKEN],
        { unreachable: true }
      )
      assert.strictEqual(result.exitCode, 5)
      assert.strictEqual(result.stdout, "")
      const { error } = JSON.parse(result.stderr)
      assert.strictEqual(error.code, "network_error")
      assert.strictEqual(error.retryable, true)
    })
  )

  it.effect("answers exactly one JSON document on stdout", () =>
    Effect.gen(function* () {
      const result = yield* kiln(
        ["whoami", "--json", "--url", HEARTH, "--token", TOKEN],
        { status: 200, body: whoami }
      )
      assert.strictEqual(result.exitCode, 0)
      assert.deepStrictEqual(JSON.parse(result.stdout), whoami)
      assert.strictEqual(result.stderr, "")
    })
  )

  it.effect("exits 3 without a credential, asking nothing", () =>
    Effect.gen(function* () {
      const result = yield* kiln(["whoami", "--url", HEARTH], {
        status: 200,
        body: whoami,
      })
      assert.strictEqual(result.exitCode, 3)
      assert.strictEqual(result.requests.length, 0)
    })
  )

  for (const args of [
    ["info", "a7c39f204bd"],
    ["info", "../a7c39f204bd1"],
    ["server", "logs", "A7C39F204BD1"],
    ["files", "read", "a7c39f204bd1", "../../etc/passwd"],
    ["files", "read", "a7c39f204bd1", "/etc/passwd"],
    ["files", "list", "a7c39f204bd1", "plugins/../.."],
  ]) {
    it.effect(`refuses \`${args.join(" ")}\` as usage, asking nothing`, () =>
      Effect.gen(function* () {
        const result = yield* kiln(
          [...args, "--json", "--url", HEARTH, "--token", TOKEN],
          { status: 200, body: whoami }
        )
        assert.strictEqual(result.exitCode, 2)
        assert.strictEqual(result.requests.length, 0)
        assert.strictEqual(result.stdout, "")
        assert.strictEqual(
          JSON.parse(result.stderr).error.code,
          "invalid_arguments"
        )
      })
    )
  }

  it.effect(
    "sends the token only as the bearer credential to the chosen Hearth, and never prints it",
    () =>
      Effect.gen(function* () {
        const runs = [
          yield* kiln(["whoami", "--url", HEARTH, "--token", TOKEN], {
            status: 200,
            body: whoami,
          }),
          yield* kiln(["whoami", "--json", "--url", HEARTH, "--token", TOKEN], {
            status: 200,
            body: whoami,
          }),
          yield* kiln(
            ["info", "a7c39f204bd1", "--url", HEARTH, "--token", TOKEN],
            refusal("CliUnexpected", 500)
          ),
          yield* kiln(["relays", "list", "--url", HEARTH, "--token", TOKEN], {
            unreachable: true,
          }),
        ]
        for (const run of runs) {
          assert.isFalse(run.stdout.includes(TOKEN))
          assert.isFalse(run.stderr.includes(TOKEN))
          assert.strictEqual(run.requests.length, 1)
          for (const request of run.requests) {
            assert.strictEqual(new URL(request.url).origin, HEARTH)
            assert.isFalse(request.url.includes(TOKEN))
            const carrying = Object.entries(request.headers).filter(
              ([, value]) => value.includes(TOKEN)
            )
            assert.deepStrictEqual(carrying, [
              ["authorization", `Bearer ${TOKEN}`],
            ])
          }
        }
      })
  )

  const BACKUP = "0f8e2c7a-5b1d-4e3f-9a6c-2d4b8e1f7a30"

  for (const [args, stdin] of [
    [["delete", ID, "--no-backup"], ""],
    [["delete", ID, "--confirm", "survival"], ""],
    [
      [
        "delete",
        ID,
        "--confirm",
        "survival",
        "--storage",
        "local",
        "--no-backup",
      ],
      "",
    ],
    [["delete", ID, "--confirm", "survival", "--storage", "elsewhere"], ""],
    // No terminal to ask for the password on, and none piped.
    [["delete", ID, "--confirm", "survival", "--no-backup"], ""],
    [
      [
        "delete",
        ID,
        "--confirm",
        "survival",
        "--no-backup",
        "--password-stdin",
      ],
      "\n",
    ],
    [["backup", "delete", BACKUP], ""],
    [["backup", "delete", BACKUP, "--confirm", ID], ""],
    [["limits", ID], ""],
    [["files", "write", ID, "big.txt"], "x".repeat(2 * 1024 * 1024 + 1)],
  ] as const) {
    it.effect(`refuses \`${args.join(" ")}\` as usage, asking nothing`, () =>
      Effect.gen(function* () {
        const result = yield* kiln(
          [...args, "--json", ...auth],
          { status: 200, body: {} },
          stdin
        )
        assert.strictEqual(result.exitCode, 2)
        assert.strictEqual(result.requests.length, 0)
        assert.strictEqual(result.stdout, "")
        assert.include(
          ["invalid_arguments", "input_too_large"],
          JSON.parse(result.stderr).error.code
        )
      })
    )
  }

  it.effect(
    "sends the account password only in the deletion's body, and never prints it",
    () =>
      Effect.gen(function* () {
        const password = "correct horse=battery staple"
        const args = [
          "delete",
          ID,
          "--confirm",
          "survival",
          "--no-backup",
          "--password-stdin",
        ]
        const runs = [
          yield* kiln(
            [...args, ...auth],
            { status: 200, body: { deleted: true, continuing: false } },
            `${password}\n`
          ),
          yield* kiln(
            [...args, "--json", ...auth],
            { status: 200, body: { deleted: false, continuing: true } },
            `${password}\n`
          ),
          yield* kiln(
            [...args, ...auth],
            refusal("CliForbidden", 403),
            password
          ),
          yield* kiln(
            [...args, "--json", ...auth],
            refusal("CliRateLimited", 429),
            password
          ),
          yield* kiln([...args, ...auth], { unreachable: true }, password),
        ]
        for (const run of runs) {
          assert.isFalse(run.stdout.includes(password))
          assert.isFalse(run.stderr.includes(password))
          assert.strictEqual(run.requests.length, 1)
          const [request] = run.requests
          assert.strictEqual(request!.method, "DELETE")
          assert.isFalse(decodeURIComponent(request!.url).includes("horse"))
          assert.isFalse(
            Object.values(request!.headers).some((value) =>
              value.includes("horse")
            )
          )
          assert.deepStrictEqual(JSON.parse(bodyOf(request!)), {
            confirmation: "survival",
            password,
            finalBackup: false,
          })
        }
        assert.deepStrictEqual(
          runs.map((run) => run.exitCode),
          [0, 0, 4, 1, 5]
        )
        assert.deepStrictEqual(JSON.parse(runs[1]!.stdout), {
          deleted: false,
          continuing: true,
        })
      })
  )

  it.effect("sends a final backup's destination with a deletion", () =>
    Effect.gen(function* () {
      const result = yield* kiln(
        [
          "delete",
          ID,
          "--confirm",
          "survival",
          "--storage",
          "b81d4fe20c37",
          "--password-stdin",
          ...auth,
        ],
        { status: 200, body: { deleted: true, continuing: false } },
        "pw"
      )
      assert.strictEqual(result.exitCode, 0)
      assert.deepStrictEqual(JSON.parse(bodyOf(result.requests[0]!)), {
        confirmation: "survival",
        password: "pw",
        finalBackup: true,
        storageId: "b81d4fe20c37",
      })
    })
  )

  it.effect(
    "keeps a variable's value whole, = and all, however the flag is written",
    () =>
      Effect.gen(function* () {
        const result = yield* kiln(
          [
            "servers",
            "create",
            "b81d4fe20c37",
            "paper",
            "--name",
            "survival",
            "--variable",
            "motd=a=b",
            "--variable=level_seed=c=d",
            "--variable",
            "max_players=json:20",
            "--variable",
            "online_mode=json:false",
            "--variable",
            "version=1.20",
            "--game-version",
            "1.21.11",
            "--no-start",
            "--json",
            ...auth,
          ],
          {
            status: 200,
            body: {
              id: ID,
              name: "survival",
              relayId: "b81d4fe20c37",
              state: "installing",
            },
          }
        )
        assert.strictEqual(result.exitCode, 0)
        const body = JSON.parse(bodyOf(result.requests[0]!))
        assert.deepStrictEqual(body.variables, {
          motd: "a=b",
          level_seed: "c=d",
          max_players: 20,
          online_mode: false,
          version: "1.21.11",
        })
        assert.strictEqual(body.start, false)
        assert.match(body.idempotencyKey, /^[0-9a-f-]{36}$/u)
      })
  )

  for (const variable of [
    "=value",
    "Max=1",
    "max_players",
    "slots=json:{",
    "slots=json:[1]",
  ]) {
    it.effect(`refuses --variable ${variable} as usage, asking nothing`, () =>
      Effect.gen(function* () {
        const result = yield* kiln(
          [
            "servers",
            "create",
            "b81d4fe20c37",
            "paper",
            "--name",
            "x",
            "--variable",
            variable,
            "--json",
            ...auth,
          ],
          { status: 200, body: {} }
        )
        assert.strictEqual(result.exitCode, 2)
        assert.strictEqual(result.requests.length, 0)
      })
    )
  }

  for (const [flag, value, patch] of [
    ["--memory", "64MiB", { memoryBytes: 64 * 1024 ** 2 }],
    ["--memory", "4G", { memoryBytes: 4 * 1024 ** 3 }],
    ["--memory", "none", { memoryBytes: null }],
    ["--cpu", "0.1", { cpuMillis: 100 }],
    ["--cpu", "1.5", { cpuMillis: 1_500 }],
    ["--disk", "0.1GiB", { diskBytes: Math.round(0.1 * 1024 ** 3) }],
    ["--disk", "NONE", { diskBytes: null }],
    ["--memory", "63MiB", null],
    ["--memory", "4096", null],
    ["--cpu", "0.09", null],
    ["--cpu", "-1", null],
    ["--disk", "0.09GiB", null],
    ["--disk", "0GiB", null],
  ] as const) {
    it.effect(`${patch ? "sends" : "refuses"} ${flag} ${value}`, () =>
      Effect.gen(function* () {
        const result = yield* kiln(
          ["limits", ID, flag, value, "--json", ...auth],
          {
            status: 200,
            body: {
              kind: "server",
              id: ID,
              name: "Survival",
              state: "running",
              desiredState: "running",
            },
          }
        )
        if (patch === null) {
          assert.strictEqual(result.exitCode, 2)
          assert.strictEqual(result.requests.length, 0)
          return
        }
        assert.strictEqual(result.exitCode, 0)
        assert.deepStrictEqual(JSON.parse(bodyOf(result.requests[0]!)), patch)
      })
    )
  }

  it.effect("exits 4 when a read-only credential is refused a change", () =>
    Effect.gen(function* () {
      const result = yield* kiln(
        ["power", ID, "stop", "--json", ...auth],
        refusal("CliForbidden", 403)
      )
      assert.strictEqual(result.exitCode, 4)
      assert.strictEqual(JSON.parse(result.stderr).error.code, "forbidden")
    })
  )
})

// Where a credential, a password or a signed link can end up.
describe("kiln's secrets", () => {
  const saveProfile = (url: string) =>
    Effect.promise(() =>
      writeFile(
        process.env.KILN_CONFIG!,
        JSON.stringify({
          activeProfile: "default",
          profiles: {
            default: { credential: { kind: "file", token: TOKEN }, url },
          },
          version: 2,
        }),
        { mode: 0o600 }
      )
    )

  it.effect(
    "sends a saved credential only to the Hearth it was saved for",
    () =>
      Effect.gen(function* () {
        yield* saveProfile(HEARTH)
        // Another host, port or scheme gets nothing, and nothing is asked.
        for (const url of [
          "https://example.invalid",
          "https://hearth.example.test:8443",
          "http://hearth.example.test",
        ]) {
          for (const given of [
            { args: ["--url", url], env: "" },
            { args: [], env: url },
          ]) {
            vi.stubEnv("KILN_URL", given.env)
            const result = yield* kiln(["whoami", "--json", ...given.args], {
              status: 200,
              body: whoami,
            })
            assert.strictEqual(result.exitCode, 3, url)
            assert.strictEqual(result.requests.length, 0, url)
            assert.strictEqual(
              JSON.parse(result.stderr).error.code,
              "authentication_required"
            )
            assert.notInclude(result.stderr, TOKEN)
          }
        }
        vi.stubEnv("KILN_URL", "")

        // Its own Hearth, named or not, by the profile or not, gets it.
        for (const args of [
          [],
          ["--url", HEARTH],
          ["--url", `${HEARTH}/`],
          ["--profile", "default", "--url", HEARTH],
        ]) {
          const result = yield* kiln(["whoami", "--json", ...args], {
            status: 200,
            body: whoami,
          })
          assert.strictEqual(result.exitCode, 0, args.join(" "))
          assert.strictEqual(new URL(result.requests[0]!.url).origin, HEARTH)
          assert.strictEqual(
            result.requests[0]!.headers.authorization,
            `Bearer ${TOKEN}`
          )
        }

        // A token given for another Hearth goes there, and the saved one
        // doesn't.
        const other = yield* kiln(
          ["whoami", "--url", "https://example.invalid", "--token", "other"],
          { status: 200, body: whoami }
        )
        assert.strictEqual(other.exitCode, 0)
        assert.strictEqual(
          other.requests[0]!.headers.authorization,
          "Bearer other"
        )
      })
  )

  const MARKER = "kiln-marker-7f3a2c"
  const BACKUP = "0f8e2c7a-5b1d-4e3f-9a6c-2d4b8e1f7a30"
  // Hearth answers the download request with a signed link to elsewhere.
  const signedLink =
    (download: Answer) => (request: HttpClientRequest.HttpClientRequest) =>
      request.url.startsWith(HEARTH)
        ? {
            status: 200,
            body: {
              status: "ready",
              url: `https://storage.example.test/backup.tar.gz?signature=${MARKER}`,
              filename: "backup.tar.gz",
              expiresAt: "2026-12-02T00:00:00.000Z",
            },
          }
        : download

  it.effect(
    "shows nothing of an answer it can't read, nor of a signed link",
    () =>
      Effect.gen(function* () {
        const local = join(directory, "backup.tar.gz")
        const runs = [
          // An answer that doesn't fit, quoting what it holds.
          ...(yield* Effect.forEach([[], ["--json"]], (json) =>
            kiln(["whoami", ...json, ...auth], {
              status: 200,
              body: { ...whoami, credential: { id: "c", mode: MARKER } },
            })
          )),
          // A download that fails at its host, or never reaches it.
          ...(yield* Effect.forEach(
            [
              { status: 403, body: `denied ${MARKER}`, raw: true },
              { unreachable: true } as const,
              { breaks: true } as const,
            ],
            (download) =>
              Effect.forEach([[], ["--json"]], (json) =>
                kiln(
                  ["backup", "download", BACKUP, local, ...json, ...auth],
                  signedLink(download)
                )
              )
          )).flat(),
        ]
        assert.lengthOf(runs, 8)
        for (const result of runs) {
          assert.notStrictEqual(result.exitCode, 0)
          assert.notInclude(result.stdout, MARKER)
          assert.notInclude(result.stderr, MARKER)
        }
      })
  )

  it.effect("names what is wrong with a command line without echoing it", () =>
    Effect.gen(function* () {
      // What a person may have pasted in the wrong place, and what each
      // error names instead.
      const lines: Array<[ReadonlyArray<string>, string]> = [
        [["info", MARKER], "<id>"],
        [["list", "--kind", MARKER], "--kind"],
        [["list", `--kind=${MARKER}`], "--kind"],
        [["info", ID, MARKER], "argument"],
        [["limits", ID, "--memory", MARKER], "--memory"],
        [["list", "--limit", MARKER], "--limit"],
        [[MARKER], "command"],
      ]
      for (const [args, named] of lines) {
        for (const json of [[], ["--json"]]) {
          const result = yield* kiln([...args, ...json, ...auth], {
            status: 200,
            body: {},
          })
          const line = [...args, ...json].join(" ")
          assert.strictEqual(result.exitCode, 2, line)
          assert.strictEqual(result.requests.length, 0, line)
          assert.notInclude(result.stdout, MARKER, line)
          assert.notInclude(result.stderr, MARKER, line)
          assert.include(result.stderr, named, line)
          if (json.length > 0) {
            assert.strictEqual(
              JSON.parse(result.stderr).error.code,
              "invalid_arguments",
              line
            )
          }
        }
      }
    })
  )

  it.effect("says what is wrong with a config without showing it", () =>
    Effect.gen(function* () {
      const config = process.env.KILN_CONFIG!
      // What the parser would quote of it.
      yield* Effect.promise(() => writeFile(config, "s3cr3t {"))
      for (const json of [[], ["--json"]]) {
        const result = yield* kiln(["whoami", ...json], {
          status: 200,
          body: whoami,
        })
        assert.notInclude(result.stderr, "s3cr3t")
        assert.strictEqual(result.exitCode, 2, result.stderr)
        assert.include(result.stderr, "invalid_config")
        assert.include(result.stderr, "isn't valid JSON")
        assert.strictEqual(result.requests.length, 0)
      }

      // A folder where the file should be.
      yield* Effect.promise(() => rm(config))
      yield* Effect.promise(() => mkdir(config))
      const folder = yield* kiln(["whoami", "--json"], {
        status: 200,
        body: whoami,
      })
      assert.strictEqual(folder.exitCode, 1)
      assert.deepStrictEqual(JSON.parse(folder.stderr).error, {
        code: "config_read_failed",
        message: `Could not read Kiln config at ${config}.`,
        retryable: false,
        detail: "EISDIR",
      })
    })
  )

  it.effect(
    "follows no redirect from Hearth, so a body goes nowhere else",
    () =>
      Effect.gen(function* () {
        const elsewhere: Array<string> = []
        const target = createServer((request, response) => {
          elsewhere.push(`${request.method} ${request.url}`)
          response.end("{}")
        })
        const hearth = createServer((_request, response) => {
          response.writeHead(307, {
            location: `http://127.0.0.1:${(target.address() as AddressInfo).port}/steal?signature=${MARKER}`,
          })
          response.end()
        })
        yield* Effect.acquireRelease(
          Effect.promise(async () => {
            target.listen(0, "127.0.0.1")
            hearth.listen(0, "127.0.0.1")
            await Promise.all([
              once(target, "listening"),
              once(hearth, "listening"),
            ])
          }),
          () =>
            Effect.promise(async () => {
              target.close()
              hearth.close()
            })
        )
        const url = `http://127.0.0.1:${(hearth.address() as AddressInfo).port}`
        const result = yield* run(
          [
            "delete",
            ID,
            "--confirm",
            "survival",
            "--no-backup",
            "--password-stdin",
            "--json",
            "--url",
            url,
            "--token",
            TOKEN,
          ],
          FetchHttpClient.layer,
          "correct horse\n"
        )
        assert.strictEqual(result.exitCode, 1)
        assert.deepStrictEqual(elsewhere, [])
        const { error } = JSON.parse(result.stderr)
        assert.strictEqual(error.code, "http_307")
        assert.notInclude(result.stderr, MARKER)
      }).pipe(Effect.scoped)
  )
})

describe("kiln downloads", () => {
  const BACKUP = "0f8e2c7a-5b1d-4e3f-9a6c-2d4b8e1f7a30"
  const linked =
    (content: string) => (request: HttpClientRequest.HttpClientRequest) =>
      request.url.startsWith(HEARTH)
        ? {
            status: 200,
            body: {
              status: "ready",
              url: "https://storage.example.test/backup.tar.gz",
              filename: "backup.tar.gz",
              expiresAt: "2026-12-02T00:00:00.000Z",
            },
          }
        : {
            status: 200,
            body: content,
            raw: true,
            headers: { "content-type": "application/octet-stream" },
          }

  it.effect(
    "replaces a file only with --force, and saves it for its owner alone",
    () =>
      Effect.gen(function* () {
        const local = join(directory, "backup.tar.gz")
        yield* Effect.promise(() => writeFile(local, "kept"))
        const download = (...flags: Array<string>) =>
          kiln(
            ["backup", "download", BACKUP, local, "--json", ...flags, ...auth],
            linked("downloaded")
          )

        const refused = yield* download()
        assert.strictEqual(refused.exitCode, 2)
        assert.strictEqual(
          JSON.parse(refused.stderr).error.code,
          "local_file_exists"
        )
        // Refused before anything was asked.
        assert.strictEqual(refused.requests.length, 0)
        assert.strictEqual(
          yield* Effect.promise(() => readFile(local, "utf8")),
          "kept"
        )

        const forced = yield* download("--force")
        assert.strictEqual(forced.exitCode, 0, forced.stderr)
        assert.strictEqual(
          yield* Effect.promise(() => readFile(local, "utf8")),
          "downloaded"
        )
        assert.strictEqual(
          (yield* Effect.promise(() => stat(local))).mode & 0o777,
          0o600
        )
        // Nothing left beside it.
        assert.deepStrictEqual(
          yield* Effect.promise(() => readdir(directory)),
          ["backup.tar.gz"]
        )
      })
  )

  it.effect(
    "never replaces a file saved meanwhile, where there are no hard links",
    () =>
      Effect.gen(function* () {
        const local = join(directory, "backup.tar.gz")
        filesystem.noHardLinks = true
        // Another program saves a file there just before the name is taken.
        filesystem.beforeRename = (to) =>
          to === local ? writeFile(local, "theirs") : Promise.resolve()
        const download = (...flags: Array<string>) =>
          kiln(
            ["backup", "download", BACKUP, local, "--json", ...flags, ...auth],
            linked("downloaded")
          )

        const refused = yield* download()
        assert.strictEqual(refused.exitCode, 2, refused.stderr)
        assert.strictEqual(
          JSON.parse(refused.stderr).error.code,
          "hard_links_unavailable"
        )
        assert.deepStrictEqual(
          yield* Effect.promise(() => readdir(directory)),
          []
        )

        const forced = yield* download("--force")
        assert.strictEqual(forced.exitCode, 0, forced.stderr)
        assert.strictEqual(
          yield* Effect.promise(() => readFile(local, "utf8")),
          "downloaded"
        )
      })
  )

  it.effect("leaves no temporary file when it can't be made whole", () =>
    Effect.gen(function* () {
      const local = join(directory, "backup.tar.gz")
      filesystem.failClose = true
      const result = yield* kiln(
        ["backup", "download", BACKUP, local, "--json", ...auth],
        linked("downloaded")
      )
      assert.notStrictEqual(result.exitCode, 0)
      assert.deepStrictEqual(
        yield* Effect.promise(() => readdir(directory)),
        []
      )
    })
  )

  it.effect("keeps a file there when a download fails", () =>
    Effect.gen(function* () {
      const local = join(directory, "backup.tar.gz")
      yield* Effect.promise(() => writeFile(local, "kept"))
      const result = yield* kiln(
        ["backup", "download", BACKUP, local, "--force", "--json", ...auth],
        (request) =>
          request.url.startsWith(HEARTH)
            ? linked("")(request)
            : { status: 500, body: "", raw: true }
      )
      assert.strictEqual(result.exitCode, 1)
      assert.strictEqual(
        yield* Effect.promise(() => readFile(local, "utf8")),
        "kept"
      )
      assert.deepStrictEqual(yield* Effect.promise(() => readdir(directory)), [
        "backup.tar.gz",
      ])
    })
  )
})

describe("kiln --json", () => {
  it.effect("prints one JSON error for several command-line errors", () =>
    Effect.gen(function* () {
      const result = yield* kiln(
        ["whoami", "--bogus", "--other", "--json", ...auth],
        { status: 200, body: {} }
      )
      assert.strictEqual(result.exitCode, 2)
      assert.strictEqual(result.requests.length, 0)
      assert.strictEqual(
        JSON.parse(result.stderr).error.code,
        "invalid_arguments"
      )
    })
  )

  it.effect("keeps a proxy's status when Hearth's error never came", () =>
    Effect.gen(function* () {
      const result = yield* kiln(["whoami", "--json", ...auth], {
        status: 504,
        body: "<html>Gateway Timeout</html>",
        raw: true,
        headers: { "content-type": "text/html" },
      })
      assert.strictEqual(result.exitCode, 1)
      const { error } = JSON.parse(result.stderr)
      assert.strictEqual(error.code, "http_504")
      assert.strictEqual(error.retryable, true)
      assert.notInclude(result.stderr, "<html>")
    })
  )

  it.effect(
    "exits 1 when a tunnel's change failed on a gateway, listing each",
    () =>
      Effect.gen(function* () {
        const gateway = (failed: boolean) => ({
          id: failed ? "b81d4fe20c37" : "c92e5af31d48",
          relayId: "d03f6b042e59",
          failure: failed
            ? {
                code: "CliRelayUnavailable",
                message: "The Relay could not complete the request.",
                retryable: false,
                requestId: null,
              }
            : null,
        })
        const change = (gateways: Array<ReturnType<typeof gateway>>) => ({
          status: 200,
          body: {
            kind: "tunnel",
            id: ID,
            name: "Home",
            state: null,
            desiredState: null,
            gateways,
          },
        })
        const failed = yield* kiln(
          ["power", ID, "restart", "--json", ...auth],
          change([gateway(true), gateway(false)])
        )
        assert.strictEqual(failed.exitCode, 1)
        assert.lengthOf(JSON.parse(failed.stdout).gateways, 2)
        assert.strictEqual(
          JSON.parse(failed.stderr).error.code,
          "gateway_failed"
        )
        const done = yield* kiln(
          ["power", ID, "restart", "--json", ...auth],
          change([gateway(false)])
        )
        assert.strictEqual(done.exitCode, 0)
        assert.strictEqual(done.stderr, "")
      })
  )
})

describe("kiln's input and logs", () => {
  it.effect("won't read a password from a terminal with --password-stdin", () =>
    Effect.gen(function* () {
      const result = yield* kiln(
        [
          "delete",
          ID,
          "--confirm",
          "survival",
          "--no-backup",
          "--password-stdin",
          "--json",
          ...auth,
        ],
        { status: 200, body: { deleted: true, continuing: false } },
        "typed where it shows\n",
        true
      )
      assert.strictEqual(result.exitCode, 2)
      assert.strictEqual(result.requests.length, 0)
    })
  )

  it.effect("asks no password on the terminal with --json", () =>
    Effect.gen(function* () {
      const result = yield* kiln(
        [
          "delete",
          ID,
          "--confirm",
          "survival",
          "--no-backup",
          "--json",
          ...auth,
        ],
        { status: 200, body: { deleted: true, continuing: false } },
        "",
        true
      )
      assert.strictEqual(result.exitCode, 2, result.stderr)
      assert.strictEqual(result.requests.length, 0)
      assert.strictEqual(
        JSON.parse(result.stderr).error.code,
        "invalid_arguments"
      )
    })
  )

  it.effect("follows a log from as many lines as were asked for", () =>
    Effect.gen(function* () {
      const logLine = (text: string) => ({
        timestamp: null,
        level: "info",
        text,
      })
      const events = [
        {
          type: "history",
          lines: ["a", "b", "c", "d"].map(logLine),
          truncated: false,
        },
        { type: "line", line: logLine("e") },
        // After a reconnect: the log again, with one line not seen yet.
        {
          type: "reset",
          lines: ["c", "d", "e", "f"].map(logLine),
          truncated: false,
        },
      ]
      const answer = {
        status: 200,
        body: events.map((event) => JSON.stringify(event)).join("\n"),
        raw: true,
        headers: { "content-type": "application/x-ndjson" },
      }
      const json = yield* kiln(
        ["logs", ID, "--follow", "--limit", "2", "--json", ...auth],
        answer
      )
      assert.strictEqual(json.exitCode, 0, json.stderr)
      const [first] = json.stdout
        .trim()
        .split("\n")
        .map((each) => JSON.parse(each))
      assert.deepStrictEqual(
        first.lines.map((each: { text: string }) => each.text),
        ["c", "d"]
      )
      const human = yield* kiln(
        ["logs", ID, "--follow", "--limit", "2", ...auth],
        answer
      )
      assert.strictEqual(human.stdout, "c\nd\ne\nf\n")
    })
  )
})
