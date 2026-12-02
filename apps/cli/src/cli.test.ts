import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Layer, Sink, Stdio } from "effect"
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

/** Runs `kiln <args>` against Hearth answering `answer`. */
const kiln = (args: ReadonlyArray<string>, answer: Answer) =>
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
})
