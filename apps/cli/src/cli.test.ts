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
import { gunzipSync } from "node:zlib"

import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Fiber, Layer, Sink, Stdio, Stream } from "effect"
import { TestClock } from "effect/testing"
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientResponse,
  type HttpClientRequest,
} from "effect/http"
import { afterEach, beforeEach, vi } from "vite-plus/test"

import { runCli } from "./cli.js"
import { CredentialManagers } from "./config.js"
import { cliVersion } from "./distribution.js"
import { TunnelTrustStore } from "./tunnel-trust-store.js"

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
  | {
      readonly status: number
      readonly body: unknown
      readonly headers?: Record<string, string>
      // Sent as it is rather than as JSON.
      readonly raw?: boolean
    }
  | { readonly unreachable: true }
  // The answer starts, then its body breaks off.
  | {
      readonly breaks: true
      readonly headers?: Record<string, string>
    }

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
            new Response(body, {
              status: 200,
              ...(answer.headers ? { headers: answer.headers } : {}),
            })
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
  it.effect(
    "keeps the Relay's advertised host and web DNS target separate from Hearth's connection",
    () =>
      Effect.gen(function* () {
        const body = {
          relay: {
            id: ID,
            name: "Edge",
            status: "connected",
            version: null,
            platform: null,
            arch: null,
          },
          address: { hostname: "2001:db8::7", port: 4100 },
          advertisedHost: "203.0.113.10",
          webDnsTarget: { host: "203.0.113.11", source: "relay" },
          node: null,
          capacity: null,
        }
        const args = ["relay", "info", ID, ...auth]
        const shown = yield* kiln(args, { status: 200, body })
        assert.strictEqual(shown.exitCode, 0, shown.stderr)
        assert.include(shown.stdout, "[2001:db8::7]:4100")
        assert.include(shown.stdout, body.advertisedHost)
        assert.include(shown.stdout, body.webDnsTarget.host)
        assert.strictEqual(shown.stderr, "")

        const json = yield* kiln([...args, "--json"], { status: 200, body })
        assert.strictEqual(json.exitCode, 0, json.stderr)
        assert.deepStrictEqual(JSON.parse(json.stdout), body)
      })
  )

  for (const [tag, status, exitCode, code] of [
    ["CliUnauthenticated", 401, 3, "authentication_required"],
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

  it.effect(
    "finds nested help after global flags without treating their values as commands",
    () =>
      Effect.gen(function* () {
        const expected = yield* kiln(["database", "query", "--help"], {
          unreachable: true,
        })
        assert.strictEqual(expected.exitCode, 0)
        for (const prefix of [
          ["--profile", "work"],
          ["--json", "--profile=work"],
          ["--url", HEARTH, "--token", TOKEN, "--json", "false"],
        ]) {
          const help = yield* kiln([...prefix, "help", "database", "query"], {
            unreachable: true,
          })
          assert.strictEqual(help.exitCode, 0)
          assert.strictEqual(help.stdout, expected.stdout)
          assert.strictEqual(help.stderr, "")
        }
        const account = yield* kiln(
          ["--url", HEARTH, "--token", "help", "whoami", "--json"],
          {
            status: 200,
            body: whoami,
          }
        )
        assert.strictEqual(account.exitCode, 0)
        assert.deepStrictEqual(JSON.parse(account.stdout), whoami)
      })
  )

  it.effect(
    "a newer Hearth leaves file contents and machine-readable output intact",
    () =>
      Effect.gen(function* () {
        const args = ["files", "read", ID, "notes.txt", ...auth]
        const file = {
          path: "notes.txt",
          content: "no newline",
          size: 10,
          encoding: "utf8",
          modifiedAt: "2026-12-08T10:00:00.000Z",
          readOnly: false,
        }
        const reply = (version: string) => ({
          status: 200,
          body: file,
          headers: {
            "content-type": "application/json",
            "kiln-version": version,
          },
        })
        const text = yield* kiln(args, reply("99.0.0"))
        assert.strictEqual(text.exitCode, 0, text.stderr)
        assert.strictEqual(text.stdout, file.content)
        assert.include(text.stderr, "99.0.0")
        assert.include(text.stderr, "kiln update")
        const json = yield* kiln([...args, "--json"], reply("99.0.0"))
        assert.strictEqual(json.exitCode, 0, json.stderr)
        assert.deepStrictEqual(JSON.parse(json.stdout), file)
        assert.strictEqual(json.stderr, "")
        for (const version of [cliVersion, "0.0.1", "99.0.0; unsafe text"]) {
          const result = yield* kiln(args, reply(version))
          assert.strictEqual(result.stderr, "")
        }
      })
  )

  it.effect(
    "a cross-channel notice preserves a refusal without suggesting the wrong update",
    () =>
      Effect.gen(function* () {
        const args = ["whoami", ...auth]
        const version = "99.0.0-nightly.1"
        const reply = {
          ...refusal("CliForbidden", 403),
          headers: {
            "content-type": "application/json",
            "kiln-version": version,
          },
        }
        const text = yield* kiln(args, reply)
        assert.strictEqual(text.exitCode, 4)
        assert.include(text.stderr, "forbidden")
        assert.include(text.stderr, version)
        assert.notInclude(text.stderr, "kiln update")
        const json = yield* kiln([...args, "--json"], reply)
        assert.strictEqual(json.exitCode, 4)
        assert.strictEqual(JSON.parse(json.stderr).error.hint, undefined)
      })
  )

  it.effect(
    "says to update when a newer Hearth answers what it can't read",
    () =>
      Effect.gen(function* () {
        // An answer of another Kiln's, as a field this CLI needs, renamed.
        const unreadable = (version: string) => ({
          status: 200,
          body: { credential: whoami.credential, person: whoami.user },
          headers: {
            "content-type": "application/json",
            "kiln-version": version,
          },
        })
        const newer = yield* kiln(
          ["whoami", "--json", ...auth],
          unreadable("99.0.0")
        )
        assert.strictEqual(newer.exitCode, 1)
        const { error } = JSON.parse(newer.stderr)
        assert.strictEqual(error.code, "invalid_response")
        assert.include(error.hint, "Kiln 99.0.0")
        assert.include(error.hint, "`kiln update`")

        // The same version: the CLI has nothing to update.
        const same = yield* kiln(
          ["whoami", "--json", ...auth],
          unreadable(cliVersion)
        )
        assert.strictEqual(JSON.parse(same.stderr).error.hint, undefined)
      })
  )

  for (const args of [
    ["info", "../a7c39f204bd1"],
    // Two files for the Brick to run: neither is read, nothing is made.
    [
      "apps",
      "create",
      ID,
      "compose",
      "--name",
      "web",
      "--repo",
      "o/n",
      "--file",
      "-",
    ],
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

  it.effect(
    "refuses a file that isn't UTF-8 text rather than send it changed, and keeps a byte order mark",
    () =>
      Effect.gen(function* () {
        const folder = yield* Effect.promise(() =>
          mkdtemp(join(tmpdir(), "kiln-text-"))
        )
        const binary = join(folder, "logo.png")
        const marked = join(folder, "notes.txt")
        yield* Effect.promise(() =>
          Promise.all([
            writeFile(
              binary,
              Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe])
            ),
            writeFile(marked, "\ufeffhello\n"),
          ])
        )
        const written = { status: 200, body: { path: "notes.txt" } }

        const refused = yield* kiln(
          ["files", "write", ID, "logo.png", binary, ...auth],
          written
        )
        assert.strictEqual(refused.exitCode, 2)
        assert.lengthOf(refused.requests, 0)

        const sent = yield* kiln(
          ["files", "write", ID, "notes.txt", marked, ...auth],
          written
        )
        assert.strictEqual(
          JSON.parse(bodyOf(sent.requests[0]!)).content,
          "\ufeffhello\n"
        )
        yield* Effect.promise(() =>
          rm(folder, { force: true, recursive: true })
        )
      })
  )

  it.effect(
    "counts only what a mount mounts as its source, beside its service and access",
    () =>
      Effect.gen(function* () {
        // Hearth's answer doesn't matter: only whether it was asked.
        const missing = {
          status: 404,
          body: { _tag: "CliNotFound", message: "No App", retryable: false },
        }
        const asked = [
          ["add", ID, "/data", "--volume", "data", "--service", "db"],
          ["update", ID, "/data", "--read-only", "--service", "db"],
          ["update", ID, "/data", "--volume", "data", "--read-only"],
        ]
        for (const args of asked) {
          const run = yield* kiln(["mounts", ...args, ...auth], missing)
          assert.lengthOf(run.requests, 1, args.join(" "))
        }
        const both = yield* kiln(
          [
            "mounts",
            "add",
            ID,
            "/data",
            "--volume",
            "a",
            "--host",
            "/srv",
            ...auth,
          ],
          missing
        )
        assert.strictEqual(both.exitCode, 2)
        assert.lengthOf(both.requests, 0)
      })
  )

  it.effect("can defer the first App deployment independently of pushes", () =>
    Effect.gen(function* () {
      const create = (...args: Array<string>) =>
        kiln(
          ["apps", "create", ID, "--name", "Site", ...args, ...auth],
          refusal("CliForbidden", 403)
        ).pipe(Effect.map(({ requests }) => JSON.parse(bodyOf(requests[0]!))))
      const repo = ["--repo", "octo/site"]
      const deferred = yield* create("dockerfile", ...repo, "--no-deploy")
      assert.isFalse(deferred.deploy)
      assert.deepStrictEqual(deferred.source, { repository: "octo/site" })
      const manual = yield* create(
        ...repo,
        "--kiln-file",
        "follow",
        "--no-deploy",
        "--no-auto-deploy"
      )
      assert.deepInclude(manual, {
        mode: "follow",
        deploy: false,
        autoDeploy: false,
      })
      const first = yield* create(
        ...repo,
        "--kiln-file",
        "init",
        "--no-auto-deploy"
      )
      assert.isFalse(first.autoDeploy)
      assert.isNotFalse(first.deploy)
    })
  )

  it.effect(
    "only grants a named field and rejects an ambiguous command before sending it",
    () =>
      Effect.gen(function* () {
        const make = (...flags: string[]) =>
          kiln(
            [
              "apps",
              "create",
              ID,
              "--name",
              "Stats",
              "--repo",
              "octo/stats",
              "--kiln-file",
              "init",
              "--alias",
              "stats",
              ...flags,
              ...auth,
            ],
            refusal("CliForbidden", 403)
          )
        const arg = "DB_HOST=store.host@" + ID
        const approved = yield* make("--bind", arg)
        assert.deepInclude(JSON.parse(bodyOf(approved.requests[0]!)), {
          alias: "stats",
          references: [
            { name: "DB_HOST", alias: "store", field: "host", sourceId: ID },
          ],
        })
        for (const args of [
          ["--bind", "DB_HOST=store@" + ID],
          ["--bind", arg, "--bind", "DB_HOST=store.password@" + ID],
          ["--bind", "DB_HOST=self.id@" + ID],
        ]) {
          const refused = yield* make(...args)
          assert.isEmpty(refused.requests)
          assert.strictEqual(refused.exitCode, 2)
        }
      })
  )
  it.effect(
    "lists variable references without printing unexpected value fields or terminal controls",
    () =>
      Effect.gen(function* () {
        const item = {
          name: "OTEL_ENDPOINT",
          id: "12345678-1234-4123-8123-123456789abc",
          scope: { kind: "relay", id: ID, label: "Relay · Web" },
          reference: "{{ var.OTEL_ENDPOINT }}",
          notes: "Telemetry\n\u001b[31mcollector",
        }
        const response = {
          status: 200,
          body: { variables: [{ ...item, value: "private-value" }] },
        }
        const args = ["variables", "list", ...auth]
        const shown = yield* kiln(args, response)
        assert.include(shown.stdout, item.reference)
        assert.include(shown.stdout, item.id)
        assert.notInclude(shown.stdout, "private-value")
        assert.notInclude(shown.stdout, "\u001b")
        const json = yield* kiln([...args, "--json"], response)
        assert.deepStrictEqual(JSON.parse(json.stdout), { variables: [item] })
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

  // A followed log prints each line once, and says a new log began only
  // when Hearth sends one.
  it.effect("follows a log through a new deployment's", () =>
    Effect.gen(function* () {
      const logLine = (text: string) => ({
        timestamp: "2026-12-08T10:00:00.000Z",
        level: "info",
        text,
      })
      const cursor = `${"a".repeat(32)}.${"b".repeat(32)}`
      const events = [
        {
          type: "history",
          lines: [logLine("build 1"), logLine("build 2")],
          truncated: false,
        },
        { type: "line", line: logLine("build 3") },
        // The new deployment starts with the line the last one ended with.
        {
          type: "reset",
          lines: [logLine("build 3"), logLine("rebuild 1")],
          truncated: false,
        },
        { type: "line", line: logLine("rebuild 2") },
      ]
      const result = yield* kiln(["logs", ID, "--follow", ...auth], {
        status: 200,
        body: events
          .map((event) => `${JSON.stringify({ ...event, cursor })}\n`)
          .join(""),
        raw: true,
        headers: { "content-type": "application/x-ndjson" },
      })
      assert.strictEqual(result.exitCode, 0, result.stderr)
      const printed = result.stdout.split("\n")
      // Some marker between the logs, whatever it says.
      assert.match(printed[3]!, /^--- .+ ---$/u)
      printed.splice(3, 1)
      assert.deepStrictEqual(printed, [
        "build 1",
        "build 2",
        "build 3",
        "build 3",
        "rebuild 1",
        "rebuild 2",
        "",
      ])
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

  // An administrator sees everyone's sources, and another person's is used
  // only when named, as `apps create --repo` does.
  it.effect(
    "reads through only the caller's own source when none is named",
    () =>
      Effect.gen(function* () {
        const theirs = "0f8e2c7a-5b1d-4e3f-9a6c-2d4b8e1f7a30"
        const mine = "7c1d4e2b-3a5f-4b6c-8d9e-0f1a2b3c4d5e"
        const sources = (listed: ReadonlyArray<unknown>) =>
          kiln(["sources", "repos", "--json", ...auth], (request) =>
            request.url.endsWith("/sources")
              ? { status: 200, body: { sources: listed } }
              : { status: 200, body: { repositories: [] } }
          )
        const others = yield* sources([
          { id: theirs, account: "other", usable: true, mine: false },
        ])
        assert.strictEqual(others.exitCode, 1)
        assert.strictEqual(JSON.parse(others.stderr).error.code, "not_found")
        assert.isFalse(
          others.requests.some((request) => request.url.includes(theirs))
        )
        const own = yield* sources([
          { id: theirs, account: "other", usable: true, mine: false },
          { id: mine, account: "me", usable: true, mine: true },
        ])
        assert.strictEqual(own.exitCode, 0)
        assert.isTrue(
          own.requests.some((request) =>
            request.url.endsWith(`/sources/${mine}/repositories`)
          )
        )
      })
  )

  it.effect("names what is wrong with a command line without echoing it", () =>
    Effect.gen(function* () {
      const envFile = join(directory, "variables.env")
      yield* Effect.promise(() =>
        writeFile(envFile, `A=1\n${MARKER} two\nB=2\n`)
      )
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
        [["relays", MARKER], "command"],
        // A secret where a variable goes, bare, or before a space or an
        // `=`: said by its place.
        [["app", "env", "set", ID, MARKER], "1st variable"],
        [["app", "env", "set", ID, "A=1", `${MARKER} B=2`], "2nd variable"],
        [["app", "env", "set", ID, `${MARKER}-x=1`], "1st variable"],
        [["app", "env", "unset", ID, "A", MARKER], "2nd name"],
        [["app", "env", "set", ID, "--file", envFile], "Line 2"],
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

  it.effect(
    "refuses a value the CLI API's request refuses as usage, sending nothing and not saying it back",
    () =>
      Effect.gen(function* () {
        // Longer than a Brick's variable may be: no flag checks it, only
        // the request's schema does.
        const args = [
          "databases",
          "create",
          ID,
          "postgres",
          "--name",
          "db",
          "--variable",
          `note=${MARKER.repeat(400)}`,
        ]
        for (const json of [[], ["--json"]]) {
          const result = yield* kiln([...args, ...json, ...auth], {
            status: 200,
            body: {},
          })
          assert.strictEqual(result.exitCode, 2)
          assert.strictEqual(result.requests.length, 0)
          assert.notInclude(result.stdout, MARKER)
          assert.notInclude(result.stderr, MARKER)
          if (json.length > 0) {
            assert.strictEqual(
              JSON.parse(result.stderr).error.code,
              "invalid_arguments"
            )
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

  // Signing out must never hand the next command, and its credential's
  // requests, to another Hearth: a profile that happens to be named
  // `default` is not a fallback.
  it.effect(
    "uses no other profile, not even one named default, after signing out",
    () =>
      Effect.gen(function* () {
        const saved = (url: string) => ({
          credential: { kind: "file", token: TOKEN },
          url,
        })
        yield* Effect.promise(() =>
          writeFile(
            process.env.KILN_CONFIG!,
            JSON.stringify({
              activeProfile: "work",
              profiles: {
                default: saved("https://other.example.test"),
                work: saved(HEARTH),
              },
              version: 2,
            }),
            { mode: 0o600 }
          )
        )
        const loggedOut = yield* kiln(["logout", "--json"], {
          unreachable: true,
        })
        assert.strictEqual(loggedOut.exitCode, 0)

        const result = yield* kiln(["whoami", "--json"], {
          status: 200,
          body: whoami,
        })
        assert.strictEqual(result.exitCode, 3)
        assert.strictEqual(result.requests.length, 0)
      })
  )

  // A token pasted where a profile's name goes stays out of the terminal.
  it.effect("doesn't say back what was typed where a profile's name goes", () =>
    Effect.gen(function* () {
      const result = yield* kiln(["whoami", "--profile", TOKEN], {
        status: 200,
        body: whoami,
      })
      assert.strictEqual(result.exitCode, 3)
      assert.strictEqual(result.requests.length, 0)
      assert.notInclude(result.stdout + result.stderr, TOKEN)
    })
  )
})

// `kiln login` and `kiln profile add` are one way of signing in; these run
// it through `profile add`, against a Hearth whose browser approves at once.
describe("kiln profiles", () => {
  const DEVICE_CODE = "d".repeat(43)
  const signedIn = (email: string) => ({
    accessToken: TOKEN,
    account: { email, name: email.split("@")[0] },
    credential: {
      expiresAt: null,
      id: "4b0c9c4e-0a63-4e0b-9a45-1f0f2b9cbb71",
      mode: "full_access",
      name: "laptop",
    },
    tokenType: "Bearer",
  })
  const hearth =
    (linkedAs: string) =>
    (request: HttpClientRequest.HttpClientRequest): Answer =>
      request.url.endsWith("/api/cli/auth/device")
        ? {
            status: 201,
            body: {
              deviceCode: DEVICE_CODE,
              expiresAt: "2026-12-06T18:00:00.000Z",
              interval: 2,
              userCode: "ABCD-2345",
              verificationUri: `${HEARTH}/cli/authorize`,
              verificationUriComplete: `${HEARTH}/cli/authorize?code=ABCD-2345`,
            },
          }
        : { status: 200, body: signedIn(linkedAs) }

  const saveConfig = (config: unknown) =>
    Effect.promise(() =>
      writeFile(process.env.KILN_CONFIG!, JSON.stringify(config), {
        mode: 0o600,
      })
    )
  const readConfig = Effect.promise(async () =>
    JSON.parse(await readFile(process.env.KILN_CONFIG!, "utf8"))
  )

  /** Runs `kiln <args>`, moving the clock on while the device flow polls. */
  const signingIn = (
    args: ReadonlyArray<string>,
    answers: (request: HttpClientRequest.HttpClientRequest) => Answer
  ) =>
    Effect.gen(function* () {
      const running = yield* kiln(args, answers).pipe(
        Effect.provideService(CredentialManagers, []),
        Effect.forkChild
      )
      // The command reads files before it polls, so it may not be waiting
      // yet when the clock first moves.
      while (running.pollUnsafe() === undefined) {
        yield* TestClock.adjust("1 second")
        yield* Effect.promise(
          () => new Promise((resolve) => setImmediate(resolve))
        )
      }
      return yield* Fiber.join(running)
    })

  it.effect(
    "adds a profile on the active profile's Hearth as the account the browser chose, and uses it",
    () =>
      Effect.gen(function* () {
        // Saved before profiles said whom they signed in as.
        yield* saveConfig({
          activeProfile: "default",
          profiles: {
            default: {
              credential: { kind: "file", token: TOKEN },
              url: HEARTH,
            },
          },
          version: 2,
        })

        const added = yield* signingIn(
          ["profile", "add", "work", "--email", "cleo@work.test", "--json"],
          hearth("ben@kiln.test")
        )

        assert.strictEqual(added.exitCode, 0, added.stderr)
        const [device] = added.requests
        assert.strictEqual(device?.url, `${HEARTH}/api/cli/auth/device`)
        assert.strictEqual(
          JSON.parse(bodyOf(device!)).accountHint,
          "cleo@work.test"
        )
        // The hint chose nothing: the profile is whom the browser linked.
        assert.deepStrictEqual(JSON.parse(added.stdout).account, {
          email: "ben@kiln.test",
          name: "ben",
        })
        const config = yield* readConfig
        assert.strictEqual(config.activeProfile, "work")
        assert.strictEqual(config.profiles.work.url, HEARTH)

        const listed = yield* kiln(["profile", "list", "--json"], {
          unreachable: true,
        })
        assert.deepStrictEqual(JSON.parse(listed.stdout), {
          activeProfile: "work",
          profiles: [
            { account: null, active: false, name: "default", url: HEARTH },
            {
              account: { email: "ben@kiln.test", name: "ben" },
              active: true,
              name: "work",
              url: HEARTH,
            },
          ],
        })

        // Adding it again would sign another account in over it.
        const again = yield* kiln(["profile", "add", "work"], {
          unreachable: true,
        })
        assert.strictEqual(again.exitCode, 2)
        assert.strictEqual(again.requests.length, 0)
      })
  )

  it.effect("removes a profile by revoking its own credential", () =>
    Effect.gen(function* () {
      const workToken = "kiln_cli_work-token-for-tests"
      yield* saveConfig({
        activeProfile: "default",
        profiles: {
          default: { credential: { kind: "file", token: TOKEN }, url: HEARTH },
          work: { credential: { kind: "file", token: workToken }, url: HEARTH },
        },
        version: 2,
      })
      // Another credential in the environment is never the one revoked.
      vi.stubEnv("KILN_TOKEN", TOKEN)

      const removed = yield* kiln(["profile", "remove", "work"], {
        status: 204,
        body: null,
        raw: true,
      })

      assert.strictEqual(removed.exitCode, 0, removed.stderr)
      assert.deepStrictEqual(
        removed.requests.map((request) => request.headers.authorization),
        [`Bearer ${workToken}`]
      )
      assert.deepStrictEqual(Object.keys((yield* readConfig).profiles), [
        "default",
      ])
    })
  )

  it.effect("switches only to a saved profile", () =>
    Effect.gen(function* () {
      const saved = { credential: { kind: "file", token: TOKEN }, url: HEARTH }
      yield* saveConfig({
        activeProfile: "default",
        profiles: { default: saved, work: saved },
        version: 2,
      })

      const missing = yield* kiln(["profile", "use", "play"], {
        unreachable: true,
      })
      assert.strictEqual(missing.exitCode, 3)
      assert.strictEqual((yield* readConfig).activeProfile, "default")

      const used = yield* kiln(["profile", "use", "work"], {
        unreachable: true,
      })
      assert.strictEqual(used.exitCode, 0, used.stderr)
      assert.strictEqual((yield* readConfig).activeProfile, "work")
    })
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
    "saves an App's file whole, and keeps what was there when it ends short or breaks off",
    () =>
      Effect.gen(function* () {
        const local = join(directory, "report.csv")
        yield* Effect.promise(() => writeFile(local, "kept"))
        // An App's files aren't served over SFTP; they come through Hearth.
        const download = (answer: Answer) =>
          kiln(
            [
              "files",
              "download",
              ID,
              "report.csv",
              local,
              "--force",
              "--json",
              ...auth,
            ],
            (request) =>
              request.url.endsWith("/sftp")
                ? refusal("CliInvalid", 400)
                : answer
          )
        const file = (body: string, size: number) => ({
          status: 200,
          body,
          raw: true,
          headers: {
            "content-type": "application/octet-stream",
            "x-kiln-size": String(size),
          },
        })

        for (const answer of [
          file("partial", 100),
          { breaks: true, headers: { "x-kiln-size": "100" } } as const,
        ]) {
          const failed = yield* download(answer)
          assert.strictEqual(failed.exitCode, 1, failed.stderr)
          assert.strictEqual(
            JSON.parse(failed.stderr).error.code,
            "download_failed"
          )
          assert.strictEqual(
            yield* Effect.promise(() => readFile(local, "utf8")),
            "kept"
          )
          assert.deepStrictEqual(
            yield* Effect.promise(() => readdir(directory)),
            ["report.csv"]
          )
        }

        const saved = yield* download(file("a,b\n1,2\n", 8))
        assert.strictEqual(saved.exitCode, 0, saved.stderr)
        assert.strictEqual(
          yield* Effect.promise(() => readFile(local, "utf8")),
          "a,b\n1,2\n"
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

describe("kiln database import", () => {
  const imported = { id: ID, bytes: 0, sha256: "a".repeat(64) }

  // Hearth, reading the dump as it arrives and answering how much came.
  const hearth = (received: Array<HttpClientRequest.HttpClientRequest>) =>
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.gen(function* () {
          received.push(request)
          const wire =
            request.body._tag === "Stream"
              ? Buffer.concat(
                  yield* Stream.runCollect(request.body.stream).pipe(
                    Effect.orDie
                  )
                )
              : Buffer.alloc(0)
          // A proxy with a body limit smaller than the SQL dump.
          if (wire.byteLength > 100 * 1024) {
            return HttpClientResponse.fromWeb(
              request,
              new Response("Request too large", { status: 413 })
            )
          }
          const body =
            request.headers["content-type"] === "application/gzip"
              ? gunzipSync(wire)
              : wire
          bodies.set(request, body)
          return HttpClientResponse.fromWeb(
            request,
            Response.json({ ...imported, bytes: body.byteLength })
          )
        })
      )
    )
  const bodies = new WeakMap<HttpClientRequest.HttpClientRequest, Buffer>()

  it.effect(
    "gets a dump through a smaller proxy limit intact from a file or standard input",
    () =>
      Effect.gen(function* () {
        // Larger than the start it checks, and than one read of the file.
        const dump = Array.from(
          { length: 6_000 },
          (_, row) => `INSERT INTO cats VALUES (${row}, 'cat ${row}');\n`
        ).join("")
        const local = join(directory, "shop.sql")
        yield* Effect.promise(() => writeFile(local, dump))

        const requests: Array<HttpClientRequest.HttpClientRequest> = []
        const fromFile = yield* run(
          ["database", "import", ID, local, ...auth],
          hearth(requests)
        )
        assert.strictEqual(fromFile.exitCode, 0, fromFile.stderr)
        assert.match(
          fromFile.stdout,
          new RegExp(
            `^Imported shop\\.sql into ${ID} \\(\\d+ KiB\\)\\.\n$`,
            "u"
          )
        )
        assert.include(fromFile.stderr, "Uploading shop.sql")

        const fromStdin = yield* run(
          ["database", "import", ID, "-", "--json", ...auth],
          hearth(requests),
          dump
        )
        assert.strictEqual(fromStdin.exitCode, 0, fromStdin.stderr)
        // Only the answer: --json prints nothing else.
        assert.deepStrictEqual(JSON.parse(fromStdin.stdout), {
          ...imported,
          bytes: Buffer.byteLength(dump),
        })
        assert.strictEqual(fromStdin.stderr, "")

        assert.strictEqual(requests.length, 2)
        for (const request of requests) {
          assert.strictEqual(request.method, "POST")
          assert.strictEqual(
            request.url,
            `${HEARTH}/api/cli/v2/instances/${ID}/import`
          )
          assert.strictEqual(bodies.get(request)?.toString(), dump)
        }
      })
  )

  it.effect("refuses what isn't a dump before sending any of it", () =>
    Effect.gen(function* () {
      const binary = join(directory, "photo.dmp")
      yield* Effect.promise(() =>
        writeFile(binary, Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x10]))
      )
      const gzipped = join(directory, "shop.sql.gz")
      yield* Effect.promise(() =>
        writeFile(gzipped, Buffer.from([0x1f, 0x8b, 0x08, 0x00]))
      )
      const requests: Array<HttpClientRequest.HttpClientRequest> = []
      for (const [source, stdin, terminal, code] of [
        [binary, "", false, "invalid_input"],
        [gzipped, "", false, "invalid_input"],
        [join(directory, "missing.sql"), "", false, "local_file_unavailable"],
        // Nothing to import.
        ["-", "", false, "invalid_input"],
        // A terminal is never read as a dump.
        ["-", "", true, "invalid_arguments"],
      ] as const) {
        const result = yield* run(
          ["database", "import", ID, source, "--json", ...auth],
          hearth(requests),
          stdin,
          terminal
        )
        assert.strictEqual(result.exitCode, 2, result.stderr)
        assert.strictEqual(result.stdout, "")
        assert.strictEqual(JSON.parse(result.stderr).error.code, code)
      }
      assert.strictEqual(requests.length, 0)
    })
  )

  it.effect(
    "reports a proxy's 413 without leaking its page or inviting a second import",
    () =>
      Effect.gen(function* () {
        const result = yield* kiln(
          ["database", "import", ID, "-", "--json", ...auth],
          {
            status: 413,
            body: "<html>private proxy details</html>",
            raw: true,
            headers: { "content-type": "text/html" },
          },
          "SELECT 1;\n"
        )
        assert.strictEqual(result.exitCode, 1)
        assert.strictEqual(result.stdout, "")
        const { error } = JSON.parse(result.stderr)
        assert.strictEqual(error.code, "http_413")
        assert.strictEqual(error.retryable, false)
        assert.include(error.detail, ID)
        assert.isString(error.hint)
        assert.notInclude(result.stderr, "private proxy details")
      })
  )

  it.effect(
    "never offers to retry an import that may have run, only one Hearth refused",
    () =>
      Effect.gen(function* () {
        const local = join(directory, "retry.sql")
        yield* Effect.promise(() => writeFile(local, "SELECT 1;\n"))
        const errorOf = (answer: { status: number; body: unknown }) =>
          kiln(
            ["database", "import", ID, local, "--json", ...auth],
            answer
          ).pipe(Effect.map((result) => JSON.parse(result.stderr).error))

        // A proxy's 503 may come after the import ran.
        const lost = yield* errorOf({ status: 503, body: "Bad gateway" })
        assert.strictEqual(lost.retryable, false)
        assert.include(lost.detail, ID)

        // A busy database refused it before anything ran.
        const busy = yield* errorOf({
          status: 409,
          body: { _tag: "CliConflict", message: "Busy", retryable: true },
        })
        assert.strictEqual(busy.retryable, true)
      })
  )
})

// Public test certificates only. Two private suffixes and a forbidden
// public suffix, each signed by a different throwaway key.
const kilnRoot = `-----BEGIN CERTIFICATE-----
MIIB8DCCAZWgAwIBAgIUG8aibkYfITRQfv8s3Baykak4tE0wCgYIKoZIzj0EAwIw
IzEhMB8GA1UEAwwYS2lsbiB0dW5uZWwgYWFhYWFhYWFhYWFhMB4XDTI2MTIxNjAw
NTQzOFoXDTI2MTIzMDAwNTQzOFowIzEhMB8GA1UEAwwYS2lsbiB0dW5uZWwgYWFh
YWFhYWFhYWFhMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1zH9JPHaoYzC4Pr2
wRvnEjnvMTez9s6VnULASHG+obrxdWNqKNe7mDSbgPaOl+vHiWNLRYas3qiZE5gO
t30OSKOBpjCBozAdBgNVHQ4EFgQUmpTvx6V08HsZNWgbeBrf9gska1AwEgYDVR0T
AQH/BAgwBgEB/wIBATAOBgNVHQ8BAf8EBAMCAQYwEwYDVR0lBAwwCgYIKwYBBQUH
AwEwSQYDVR0eAQH/BD8wPaAJMAeCBS5raWxuoTAwCocIAAAAAAAAAAAwIocgAAAA
AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAwCgYIKoZIzj0EAwIDSQAwRgIh
AJKVeiBcJGrkwuobA/g4lPiAaR9TVybmlliPzPKWuGRUAiEA2ZNNIctNvt58C42/
sK3g9Ki8BfiPEjci0HrIDZo8Fp4=
-----END CERTIFICATE-----`
const labRoot = `-----BEGIN CERTIFICATE-----
MIIB9zCCAZ2gAwIBAgIUImmEXkg0XdfoTAcp1Sqnsv+trCMwCgYIKoZIzj0EAwIw
IzEhMB8GA1UEAwwYS2lsbiB0dW5uZWwgYmJiYmJiYmJiYmJiMB4XDTI2MTIxNjAw
NTQzOFoXDTI2MTIzMDAwNTQzOFowIzEhMB8GA1UEAwwYS2lsbiB0dW5uZWwgYmJi
YmJiYmJiYmJiMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAERS9wfYka/vSGC/ph
j8V+pbSXT26qvDShmx/r9ErmM3e+e2AWg4YnBdyDdyBy1zMXZRyaO+qWcWffrxIf
bdtoYaOBrjCBqzAdBgNVHQ4EFgQUQ3gbSucX//Vq0GJ/9j2mY6nm6IgwEgYDVR0T
AQH/BAgwBgEB/wIBATAOBgNVHQ8BAf8EBAMCAQYwEwYDVR0lBAwwCgYIKwYBBQUH
AwEwUQYDVR0eAQH/BEcwRaARMA+CDS5sYWIuaW50ZXJuYWyhMDAKhwgAAAAAAAAA
ADAihyAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADAKBggqhkjOPQQD
AgNIADBFAiA4DupJKdDpxHlDF5JkMiSi2gpuMkuWhxvQmqaT4NTUQgIhALvFE20g
uG8sBh10wh+ZjsyDrK7s4rPO0f+Dker2E/oH
-----END CERTIFICATE-----`
const publicRoot = `-----BEGIN CERTIFICATE-----
MIIB7jCCAZSgAwIBAgIUV9MIl3Jpz2DB+LwB8r1K4KSOnHowCgYIKoZIzj0EAwIw
IzEhMB8GA1UEAwwYS2lsbiB0dW5uZWwgY2NjY2NjY2NjY2NjMB4XDTI2MTIxNjAw
NTQzOFoXDTI2MTIzMDAwNTQzOFowIzEhMB8GA1UEAwwYS2lsbiB0dW5uZWwgY2Nj
Y2NjY2NjY2NjMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEMds5DXUbH4sr/F+/
w1nA/OWmX3/QJH+/vCXTzvA0igD+3ubbk0zjCs2LgHAaeHkVbzkZiaEslIiqj4Uz
3dBHh6OBpTCBojAdBgNVHQ4EFgQUX0wzh8C8SIHy7KgJXbRx6jRmx9MwEgYDVR0T
AQH/BAgwBgEB/wIBATAOBgNVHQ8BAf8EBAMCAQYwEwYDVR0lBAwwCgYIKwYBBQUH
AwEwSAYDVR0eAQH/BD4wPKAIMAaCBC5kZXahMDAKhwgAAAAAAAAAADAihyAAAAAA
AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADAKBggqhkjOPQQDAgNIADBFAiEA
icw/y6bVo+k03dQio7wSFw01F9jHOAVSH0ybSA4MFo4CIA6JxugrNUIoq4/PD8l8
wcCpZA2peb6NIAMKtGAc86/0
-----END CERTIFICATE-----`

describe("device trust", () => {
  const first = "aaaaaaaaaaaa"
  const second = "bbbbbbbbbbbb"
  const unused = "dddddddddddd"
  const trust = ["tunnel", "trust", ...auth]
  const roots = (request: HttpClientRequest.HttpClientRequest): Answer => {
    if (request.url.endsWith("/instances"))
      return {
        status: 200,
        body: {
          instances: [first, second, unused].map((id) => ({
            kind: "tunnel",
            id,
            name: id,
            gateways: [],
          })),
        },
      }
    if (request.url.endsWith(unused + "/tunnel-ca"))
      return refusal("CliInvalid", 400)
    return {
      status: 200,
      body: { certificate: request.url.includes(first) ? kilnRoot : labRoot },
    }
  }
  const validTime = TestClock.setTime(Date.parse("2026-12-17T00:00:00Z"))
  it.effect(
    "shares signed-in Hearth URLs without credentials or local store access",
    () =>
      Effect.gen(function* () {
        yield* validTime
        const result = yield* kiln([...trust, "--links", "--json"], roots).pipe(
          Effect.provideService(TunnelTrustStore, () =>
            Effect.die("unexpected store access")
          )
        )
        assert.strictEqual(result.exitCode, 0, result.stderr)
        assert.isFalse(result.stdout.includes(TOKEN))
        const info = JSON.parse(result.stdout)
        assert.strictEqual(info.hearth, HEARTH + "/infra/tunnels")
        for (const row of info.tunnels) {
          for (const url of Object.values<string>(row.links)) {
            const parsed = new URL(url)
            assert.strictEqual(parsed.origin, HEARTH)
            assert.strictEqual(parsed.search, "")
            assert.isTrue(parsed.pathname.includes("/" + row.id + "/"))
          }
        }
      })
  )
  it.effect(
    "checks all HTTPS roots independently without installing in scripts, including after a user removes trust",
    () =>
      Effect.gen(function* () {
        yield* validTime
        const trusted = new Set([first])
        const denied = new Set<string>()
        const read = (...flags: string[]) =>
          kiln([...trust, ...flags, "--json"], roots).pipe(
            Effect.provideService(TunnelTrustStore, (root) =>
              Effect.succeed({
                scope: "test account",
                status: Effect.sync(() =>
                  denied.has(root.id)
                    ? ("denied" as const)
                    : trusted.has(root.id)
                      ? ("trusted" as const)
                      : ("missing" as const)
                ),
                install: Effect.die(
                  "A status check must never install a certificate"
                ),
              })
            )
          )
        const initial = yield* read()
        assert.strictEqual(initial.exitCode, 0, initial.stderr)
        assert.deepEqual(
          JSON.parse(initial.stdout).tunnels.map(
            (t: { status: string }) => t.status
          ),
          ["trusted", "missing"]
        )
        trusted.add(second)
        assert.strictEqual((yield* read("--check")).exitCode, 0)
        trusted.delete(first)
        const removed = yield* read("--check")
        assert.strictEqual(removed.exitCode, 1)
        assert.strictEqual(
          JSON.parse(removed.stdout).tunnels[0].status,
          "missing"
        )
        denied.add(first)
        const blocked = yield* read("--check")
        assert.strictEqual(blocked.exitCode, 1)
        assert.deepEqual(
          JSON.parse(blocked.stdout).tunnels.map(
            (t: { status: string }) => t.status
          ),
          ["denied", "trusted"]
        )
      })
  )
  it.effect(
    "exports only the requested public root and rejects a mismatched, public or expired authority",
    () =>
      Effect.gen(function* () {
        yield* validTime
        const exportRoot = (id: string, certificate: string) =>
          kiln([...trust, id, "--pem"], { status: 200, body: { certificate } })
        const ok = yield* exportRoot(first, kilnRoot)
        assert.strictEqual(ok.exitCode, 0, ok.stderr)
        assert.strictEqual(ok.stdout.trim(), kilnRoot)
        for (const [id, certificate] of [
          [second, kilnRoot],
          ["cccccccccccc", publicRoot],
        ] as const) {
          const refused = yield* exportRoot(id, certificate)
          assert.strictEqual(refused.exitCode, 1)
          assert.strictEqual(refused.stdout, "")
          assert.include(refused.stderr, "invalid_ca")
        }
        yield* TestClock.setTime(Date.parse("2027-02-01T00:00:00Z"))
        assert.strictEqual((yield* exportRoot(first, kilnRoot)).exitCode, 1)
      })
  )
})
