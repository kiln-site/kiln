import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Duration, Effect, Fiber, Layer, Sink, Stdio, Stream } from "effect"
import { TestClock } from "effect/testing"
import {
  HttpClient,
  HttpClientResponse,
  type HttpClientRequest,
} from "effect/http"
import { afterEach, beforeEach, vi } from "vite-plus/test"

import { runCli } from "./cli.js"
import { deadline } from "./commands/watch.js"
import { commandError } from "./errors.js"

// Commands that wait on what Hearth streams: when they stop, how they exit,
// and what they count. Each runs the real command line against a stand-in
// for Hearth that streams as the test says.

const TOKEN = "kiln_cli_secret-token-for-tests"
const HEARTH = "https://hearth.example.test"
const ID = "a7c39f204bd1"
const auth = ["--url", HEARTH, "--token", TOKEN]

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

/** An NDJSON answer whose lines the test sends, and may end, as it goes. */
const streamed = () => {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({
    start(started) {
      controller = started
    },
  })
  const encoder = new TextEncoder()
  return {
    body,
    send: (...values: ReadonlyArray<unknown>) =>
      values.forEach((value) =>
        controller.enqueue(encoder.encode(`${JSON.stringify(value)}\n`))
      ),
    end: () => controller.close(),
  }
}

type Reply =
  | { readonly status: number; readonly body: unknown }
  | { readonly stream: ReadableStream<Uint8Array> }
  // Hearth never answers.
  | { readonly stalls: true }

/** Runs `kiln <args>` against Hearth answering each request with `answer`. */
const kiln = (
  args: ReadonlyArray<string>,
  answer: (request: HttpClientRequest.HttpClientRequest) => Reply
) =>
  Effect.gen(function* () {
    const http = HttpClient.make((request) => {
      const reply = answer(request)
      if ("stalls" in reply) return Effect.never
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          "stream" in reply
            ? new Response(reply.stream, {
                status: 200,
                headers: { "content-type": "application/x-ndjson" },
              })
            : new Response(JSON.stringify(reply.body), {
                status: reply.status,
                headers: { "content-type": "application/json" },
              })
        )
      )
    })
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
            args: Effect.succeed([...args, ...auth]),
            stdin: Stream.empty,
            stdout: collect(stdout),
            stderr: collect(stderr),
            stdinIsTerminal: Effect.succeed(false),
          }),
          Layer.succeed(HttpClient.HttpClient, http)
        )
      )
    )
    return { exitCode, stdout: stdout.join(""), stderr: stderr.join("") }
  })

/** The same, moving the clock on until it ends. */
const kilnOverTime = (
  args: ReadonlyArray<string>,
  answer: (request: HttpClientRequest.HttpClientRequest) => Reply
) =>
  Effect.gen(function* () {
    const running = yield* Effect.forkChild(kiln(args, answer))
    while (running.pollUnsafe() === undefined) {
      // What the stand-in streams arrives through the event loop.
      yield* Effect.promise(() => new Promise((done) => setImmediate(done)))
      yield* TestClock.adjust("500 millis")
    }
    return yield* Fiber.join(running)
  })

const pathOf = (request: HttpClientRequest.HttpClientRequest) =>
  new URL(request.url).pathname.replace("/api/cli/v2", "")

const status = (fields: Record<string, unknown>) => ({
  kind: "server",
  id: ID,
  name: "Survival",
  state: "running",
  desiredState: "running",
  reason: null,
  startedAt: "2026-12-09T10:00:00.000Z",
  readyAt: null,
  deployment: null,
  containers: null,
  ...fields,
})

const notFound = {
  status: 404,
  body: {
    _tag: "CliNotFound",
    message: "Instance not found.",
    retryable: false,
    requestId: "6f1c3f6e-3d0b-4a53-9a3e-5b8f1f2c9d10",
  },
}

describe("kiln wait", () => {
  // A game server that failed before anyone started it doesn't end the
  // wait; one that fails once it's asked to run does, with its reason.
  it.effect("ends on the state it waits for, or a failure on the way", () =>
    Effect.gen(function* () {
      const watch = (statuses: ReadonlyArray<unknown>) => {
        const answer = streamed()
        answer.send(...statuses)
        return answer.body
      }
      const reached = yield* kiln(["wait", ID, "--json"], () => ({
        stream: watch([
          status({ state: "failed", desiredState: "stopped" }),
          status({ state: "starting" }),
          status({ state: "running" }),
        ]),
      }))
      assert.strictEqual(reached.exitCode, 0, reached.stderr)
      assert.strictEqual(JSON.parse(reached.stdout).state, "running")

      const failed = yield* kiln(["wait", ID, "--json"], () => ({
        stream: watch([
          status({ state: "starting" }),
          status({ state: "failed", reason: "Exited with code 1" }),
        ]),
      }))
      assert.strictEqual(failed.exitCode, 1)
      assert.strictEqual(JSON.parse(failed.stdout).state, "failed")
      const error = JSON.parse(failed.stderr).error
      assert.strictEqual(error.code, "instance_failed")
      assert.include(error.message, "Exited with code 1")
    })
  )

  it.effect("gives up after --timeout, exiting 6", () =>
    Effect.gen(function* () {
      const answer = streamed()
      answer.send(status({ state: "starting" }))
      const result = yield* kilnOverTime(
        ["wait", ID, "--timeout", "30s", "--json"],
        () => ({ stream: answer.body })
      )
      assert.strictEqual(result.exitCode, 6)
      assert.strictEqual(JSON.parse(result.stdout).state, "starting")
      assert.strictEqual(JSON.parse(result.stderr).error.code, "timeout")
    })
  )

  // A watch that ends is opened again; one Hearth refuses, as one of an
  // instance that's gone, ends the wait.
  it.effect("opens a watch that ended again, until Hearth refuses it", () =>
    Effect.gen(function* () {
      let opened = 0
      const answers = (afterFirst: () => Reply) => () => {
        opened += 1
        if (opened > 1) return afterFirst()
        const first = streamed()
        first.send(status({ state: "starting" }))
        first.end()
        return { stream: first.body }
      }
      const reopened = yield* kilnOverTime(
        ["wait", ID],
        answers(() => {
          const second = streamed()
          second.send(status({ state: "running" }))
          return { stream: second.body }
        })
      )
      assert.strictEqual(reopened.exitCode, 0, reopened.stderr)

      opened = 0
      const gone = yield* kilnOverTime(
        ["wait", ID, "--json"],
        answers(() => notFound)
      )
      assert.strictEqual(gone.exitCode, 1)
      assert.strictEqual(JSON.parse(gone.stderr).error.code, "not_found")
    })
  )
})

describe("kiln power --wait", () => {
  // Hearth can still hold the run before the restart: only the run that
  // started since counts.
  it.effect("waits for the run a restart started, not the one before", () =>
    Effect.gen(function* () {
      const before = "2026-12-09T10:00:00.000Z"
      const after = "2026-12-09T10:05:00.000Z"
      let watches = 0
      const result = yield* kiln(
        ["power", ID, "restart", "--wait", "--json"],
        (request) => {
          if (pathOf(request) === `/instances/${ID}/power`) {
            return {
              status: 200,
              body: {
                kind: "server",
                id: ID,
                name: "Survival",
                state: "stopping",
                desiredState: "running",
              },
            }
          }
          watches += 1
          const answer = streamed()
          answer.send(
            ...(watches === 1
              ? [status({ startedAt: before })]
              : [
                  status({ startedAt: before }),
                  status({ state: "starting", startedAt: after }),
                  status({ startedAt: after }),
                ])
          )
          return { stream: answer.body }
        }
      )
      assert.strictEqual(result.exitCode, 0, result.stderr)
      const printed = JSON.parse(result.stdout)
      assert.strictEqual(printed.status.state, "running")
      assert.strictEqual(printed.status.startedAt, after)
    })
  )
})

describe("a wait's --timeout", () => {
  // Telling what the instance is comes first, and counts: nothing is asked
  // of one Hearth says nothing of in time.
  it.effect("covers telling what the instance is, and nothing is sent once it passes", () =>
    Effect.gen(function* () {
      for (const args of [
        ["server", "wait", ID, "--timeout", "1s"],
        ["server", "power", ID, "start", "--wait", "--timeout", "1s"],
        ["server", "console", ID, "list", "--wait", "--timeout", "1s"],
      ]) {
        const methods: Array<string> = []
        const result = yield* kilnOverTime(args, (request) => {
          methods.push(request.method)
          return { stalls: true }
        })
        assert.strictEqual(result.exitCode, 6, `${args.join(" ")}: ${result.stderr}`)
        assert.notInclude(methods, "POST", args.join(" "))
      }
    })
  )

  // A step that finished just as the time ran out leaves none to send in.
  it.effect("starts nothing once no time is left", () =>
    Effect.gen(function* () {
      const { within } = yield* deadline(Duration.seconds(1))
      yield* TestClock.adjust("1 second")
      let sent = false
      const refused = yield* within(
        Effect.sync(() => {
          sent = true
        }),
        () => commandError({ code: "timeout", message: "may have been sent" }),
        () => commandError({ code: "timeout", message: "wasn't sent" })
      ).pipe(Effect.flip)
      assert.strictEqual(refused.message, "wasn't sent")
      assert.isFalse(sent)
    })
  )
})

describe("kiln power start --wait", () => {
  // A start that finds a run already under way waits for that one.
  it.effect("takes a run that was already starting", () =>
    Effect.gen(function* () {
      const started = "2026-12-09T10:00:00.000Z"
      let watches = 0
      const result = yield* kiln(
        ["power", ID, "start", "--wait", "--json"],
        (request) => {
          if (pathOf(request) === `/instances/${ID}/power`) {
            return {
              status: 200,
              body: {
                kind: "server",
                id: ID,
                name: "Survival",
                state: "starting",
                desiredState: "running",
              },
            }
          }
          watches += 1
          const answer = streamed()
          answer.send(
            ...(watches === 1
              ? [status({ state: "starting", startedAt: started })]
              : [
                  status({ state: "starting", startedAt: started }),
                  status({ startedAt: started }),
                ])
          )
          return { stream: answer.body }
        }
      )
      assert.strictEqual(result.exitCode, 0, result.stderr)
      assert.strictEqual(JSON.parse(result.stdout).status.state, "running")
    })
  )
})

describe("kiln console --wait", () => {
  const logLine = (text: string) => ({
    timestamp: "2026-12-09T10:00:00.000Z",
    level: "info",
    text,
  })

  // A console that answers the command only to whoever follows it when
  // the command arrives, as a Relay's does, then stays open.
  const relayConsole = () => {
    const followers: Array<ReturnType<typeof streamed>> = []
    return {
      answer:
        (reply: ReadonlyArray<string>) =>
        (request: HttpClientRequest.HttpClientRequest): Reply => {
          if (pathOf(request) === `/instances/${ID}/console`) {
            for (const follower of followers) {
              follower.send(
                ...reply.map((text) => ({ type: "line", line: logLine(text) }))
              )
            }
            return { status: 200, body: { command: "plugins" } }
          }
          const follower = streamed()
          follower.send({
            type: "history",
            lines: [logLine("before the command")],
            truncated: true,
          })
          followers.push(follower)
          return { stream: follower.body }
        },
    }
  }

  it.effect("prints what follows the command, up to --until", () =>
    Effect.gen(function* () {
      const result = yield* kiln(
        ["console", ID, "plugins", "--until", "^Plugins \\("],
        relayConsole().answer([
          "[Server] Bukkit Plugins:",
          "Plugins (2): Alpha, Beta",
          "after the match",
        ])
      )
      assert.strictEqual(result.exitCode, 0, result.stderr)
      assert.strictEqual(
        result.stdout,
        "[Server] Bukkit Plugins:\nPlugins (2): Alpha, Beta\n"
      )
    })
  )

  it.effect("stops once it goes quiet, or times out short of --until", () =>
    Effect.gen(function* () {
      const quiet = yield* kilnOverTime(
        ["console", ID, "plugins", "--wait", "--json"],
        relayConsole().answer(["Plugins (0):"])
      )
      assert.strictEqual(quiet.exitCode, 0, quiet.stderr)
      assert.deepStrictEqual(JSON.parse(quiet.stdout), {
        command: "plugins",
        lines: [logLine("Plugins (0):")],
        ended: "quiet",
      })

      const unmatched = yield* kilnOverTime(
        ["console", ID, "plugins", "--until", "Done", "--json"],
        relayConsole().answer(["Plugins (0):"])
      )
      assert.strictEqual(unmatched.exitCode, 6)
      assert.deepStrictEqual(JSON.parse(unmatched.stdout).lines, [
        logLine("Plugins (0):"),
      ])
      assert.strictEqual(JSON.parse(unmatched.stderr).error.code, "timeout")
    })
  )
})
