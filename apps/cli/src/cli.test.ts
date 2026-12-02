import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Layer, Sink, Stdio, Stream } from "effect"
import {
  HttpClient,
  HttpClientError,
  HttpClientResponse,
  type HttpClientRequest,
} from "effect/http"
import { afterEach, beforeEach, vi } from "vite-plus/test"

import { runCli } from "./cli.js"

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
  await rm(directory, { force: true, recursive: true })
})

type Answer =
  | { readonly status: number; readonly body: unknown }
  | { readonly unreachable: true }

/**
 * Runs `kiln <args>` against Hearth answering `answer`, with `stdin` on
 * standard input.
 */
const kiln = (args: ReadonlyArray<string>, answer: Answer, stdin = "") =>
  Effect.gen(function* () {
    const requests: Array<HttpClientRequest.HttpClientRequest> = []
    const stdout: Array<string> = []
    const stderr: Array<string> = []
    const decoder = new TextDecoder()
    const collect = (into: Array<string>) => () =>
      Sink.forEach((chunk: string | Uint8Array) =>
        Effect.sync(() => {
          into.push(typeof chunk === "string" ? chunk : decoder.decode(chunk))
        })
      )
    const http = HttpClient.make((request) => {
      requests.push(request)
      if ("unreachable" in answer) {
        return Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({
              request,
              cause: new Error("connect ECONNREFUSED"),
            }),
          })
        )
      }
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(JSON.stringify(answer.body), {
            status: answer.status,
            headers: { "content-type": "application/json" },
          })
        )
      )
    })
    const exitCode = yield* runCli.pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          Stdio.layerTest({
            args: Effect.succeed(args),
            stdin: Stream.make(new TextEncoder().encode(stdin)),
            stdout: collect(stdout),
            stderr: collect(stderr),
          }),
          Layer.succeed(HttpClient.HttpClient, http)
        )
      )
    )
    return {
      exitCode,
      requests,
      stdout: stdout.join(""),
      stderr: stderr.join(""),
    }
  })

/** What a request carried as its body, as text. */
const bodyOf = (request: HttpClientRequest.HttpClientRequest) =>
  request.body._tag === "Uint8Array"
    ? new TextDecoder().decode(request.body.body)
    : ""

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

  const ID = "a7c39f204bd1"
  const BACKUP = "0f8e2c7a-5b1d-4e3f-9a6c-2d4b8e1f7a30"
  const auth = ["--url", HEARTH, "--token", TOKEN]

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
