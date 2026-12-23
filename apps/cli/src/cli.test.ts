import { once } from "node:events"
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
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
  HttpClientResponse,
  type HttpClientRequest,
} from "effect/http"
import { afterEach, beforeEach, vi } from "vite-plus/test"

import { runCli } from "./cli.js"

// Where the credential goes, and what a download may replace. Each runs the
// real command line against a stand-in for Hearth's network.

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
  // The answer starts, then its body breaks off.
  | {
      readonly breaks: true
      readonly headers?: Record<string, string>
    }

/** Runs `kiln <args>` against Hearth answering each request as `answers` says. */
const kiln = (
  args: ReadonlyArray<string>,
  answers: Answer | ((request: HttpClientRequest.HttpClientRequest) => Answer)
) =>
  Effect.gen(function* () {
    const requests: Array<HttpClientRequest.HttpClientRequest> = []
    const http = HttpClient.make((request) => {
      requests.push(request)
      const answer = typeof answers === "function" ? answers(request) : answers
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
      ...(yield* run(args, Layer.succeed(HttpClient.HttpClient, http))),
      requests,
    }
  })

/** Runs `kiln <args>` on `http`, with `stdin` on standard input. */
const run = (
  args: ReadonlyArray<string>,
  http: Layer.Layer<HttpClient.HttpClient>,
  stdin = ""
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
            stdinIsTerminal: Effect.succeed(false),
          }),
          http
        )
      )
    )
    return { exitCode, stdout: stdout.join(""), stderr: stderr.join("") }
  })

const ID = "a7c39f204bd1"
const auth = ["--url", HEARTH, "--token", TOKEN]

const whoami = {
  credential: { id: "4b0c9c4e-0a63-4e0b-9a45-1f0f2b9cbb71", mode: "read_only" },
  user: { email: "ada@example.test", id: "user-1", name: "Ada" },
}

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
            location: `http://127.0.0.1:${(target.address() as AddressInfo).port}/steal`,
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
        assert.strictEqual(JSON.parse(result.stderr).error.code, "http_307")
      }).pipe(Effect.scoped)
  )
})

describe("kiln downloads", () => {
  it.effect(
    "replaces a file only with --force, and never with a download that ends short or breaks off",
    () =>
      Effect.gen(function* () {
        const local = join(directory, "report.csv")
        yield* Effect.promise(() => writeFile(local, "kept"))
        // An App's files aren't served over SFTP; they come through Hearth.
        const download = (answer: Answer, ...flags: Array<string>) =>
          kiln(
            [
              "files",
              "download",
              ID,
              "report.csv",
              local,
              "--json",
              ...flags,
              ...auth,
            ],
            (request) =>
              request.url.endsWith("/sftp")
                ? {
                    status: 400,
                    body: {
                      _tag: "CliInvalid",
                      message: "An App has no SFTP",
                      retryable: false,
                      requestId: "6f1c3f6e-3d0b-4a53-9a3e-5b8f1f2c9d10",
                    },
                  }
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
          const failed = yield* download(answer, "--force")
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

        const whole = file("a,b\n1,2\n", 8)
        const refused = yield* download(whole)
        assert.strictEqual(
          JSON.parse(refused.stderr).error.code,
          "local_file_exists"
        )
        assert.strictEqual(
          yield* Effect.promise(() => readFile(local, "utf8")),
          "kept"
        )

        const saved = yield* download(whole, "--force")
        assert.strictEqual(saved.exitCode, 0, saved.stderr)
        assert.strictEqual(
          yield* Effect.promise(() => readFile(local, "utf8")),
          "a,b\n1,2\n"
        )
      })
  )
})
