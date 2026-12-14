import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Fiber, Layer, Option, Sink, Stdio, Stream } from "effect"
import { TestClock } from "effect/testing"
import { HttpClient, HttpClientResponse, HttpClientRequest } from "effect/http"
import { afterEach, beforeEach, vi } from "vite-plus/test"

import { runCli } from "./cli.js"

// The waiting commands, run against a stand-in Hearth that streams as each test says.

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
    disconnect: () => controller.error(new Error("socket closed")),
  }
}

type Reply =
  | { readonly status: number; readonly body: unknown }
  | { readonly stream: ReadableStream<Uint8Array> }

/** Runs `kiln <args>` against Hearth answering each request with `answer`. */
const kiln = (
  args: ReadonlyArray<string>,
  answer: (request: HttpClientRequest.HttpClientRequest) => Reply
) =>
  Effect.gen(function* () {
    const http = HttpClient.make((request) => {
      const reply = answer(request)
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          "stream" in reply
            ? new Response(reply.stream, {
                status: 200,
                headers: {
                  "content-type": "application/x-ndjson",
                  "kiln-version": "99.0.0",
                },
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
  // A failure before anyone asked it to run doesn't end the wait.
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

  // As one from a Hearth of another Kiln version: reopening meets it again.
  it.effect("ends on a status it can't read, after one it could", () =>
    Effect.gen(function* () {
      const answer = () => {
        const watch = streamed()
        watch.send(status({ state: "starting" }), status({ kind: "satellite" }))
        return { stream: watch.body }
      }
      const result = yield* kilnOverTime(
        ["wait", ID, "--timeout", "30s", "--json"],
        answer
      )
      assert.strictEqual(result.exitCode, 1)
      assert.strictEqual(
        JSON.parse(result.stderr).error.code,
        "invalid_response"
      )
    })
  )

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

  // A tunnel has no state to wait for: nothing is sent to its gateways.
  it.effect("refuses a tunnel before sending it anything", () =>
    Effect.gen(function* () {
      const methods: Array<string> = []
      const result = yield* kiln(["power", ID, "stop", "--wait"], (request) => {
        methods.push(request.method)
        return {
          status: 400,
          body: {
            _tag: "CliInvalid",
            message:
              "The tunnel has no state of its own; watch one of its gateways.",
            retryable: false,
          },
        }
      })
      assert.notStrictEqual(result.exitCode, 0)
      assert.notInclude(methods, "POST")
    })
  )
})

const cursor = (n: number) => `${"a".repeat(32)}.${String(n).padStart(32, "0")}`

describe("kiln logs --follow", () => {
  const line = (text: string) => ({ text, timestamp: null, level: "info" })
  const first = {
    type: "history",
    lines: [line("building")],
    truncated: false,
  }

  const queryOf = (request: HttpClientRequest.HttpClientRequest) =>
    Option.getOrThrow(HttpClientRequest.toUrl(request)).searchParams

  // Break off mid-record after the preceding events have been delivered.
  const log = (events: ReadonlyArray<unknown>, broken = false): Reply => {
    const encoder = new TextEncoder()
    let next = 0
    return {
      stream: new ReadableStream<Uint8Array>({
        pull(controller) {
          if (next < events.length) {
            const value = events[next++]
            const encoded =
              typeof value === "string" ? value : JSON.stringify(value)
            controller.enqueue(encoder.encode(`${encoded}\n`))
          } else if (!broken) controller.close()
          else if (next++ === events.length) {
            controller.enqueue(
              encoder.encode(`{"type":"line","line":{"text":"${TOKEN}`)
            )
          } else controller.error(new Error(`socket closed: ${TOKEN}`))
        },
      }),
    }
  }

  it.effect("shows one update notice across log reconnects", () =>
    Effect.gen(function* () {
      const result = yield* kilnOverTime(["logs", ID, "-f"], (request) =>
        queryOf(request).has("after")
          ? log([{ type: "line", line: line("finished"), cursor: cursor(2) }])
          : log([{ ...first, cursor: cursor(1) }], true)
      )
      assert.strictEqual(result.exitCode, 0, result.stderr)
      assert.strictEqual(result.stdout, "building\nfinished\n")
      assert.lengthOf(result.stderr.match(/kiln update/gu) ?? [], 1)
    })
  )

  it.effect(
    "resumes after the last complete event when the response breaks",
    () =>
      Effect.gen(function* () {
        const second = { type: "line", line: line("step 2") }
        const third = { type: "line", line: line("step 3") }
        const result = yield* kilnOverTime(
          ["logs", ID, "--deployment", "--follow", "--json"],
          (request) => {
            const query = queryOf(request)
            if (!query.has("after"))
              return log(
                [
                  { ...first, cursor: cursor(1) },
                  { ...second, cursor: cursor(2) },
                ],
                true
              )
            return query.get("after") === cursor(2) &&
              query.get("source") === "deployment"
              ? log([{ ...third, cursor: cursor(3) }])
              : notFound
          }
        )
        assert.strictEqual(result.exitCode, 0, result.stderr)
        assert.strictEqual(result.stderr, "")
        assert.deepStrictEqual(
          result.stdout
            .trim()
            .split("\n")
            .map((s) => JSON.parse(s)),
          [first, second, third]
        )
      })
  )

  it.effect(
    "resumes a deployment log through a proxy outage during a Hearth restart",
    () =>
      Effect.gen(function* () {
        const outage = [502, 503, 504, 502]
        const finished = { type: "line", line: line("finished") }
        const result = yield* kilnOverTime(
          ["logs", ID, "-f", "--json"],
          (request) => {
            if (!queryOf(request).has("after"))
              return log([{ ...first, cursor: cursor(1) }], true)
            const status = outage.shift()
            if (status) return { status, body: "upstream unavailable" }
            return log([{ ...finished, cursor: cursor(2) }])
          }
        )
        assert.strictEqual(result.exitCode, 0, result.stderr)
        assert.deepStrictEqual(
          result.stdout
            .trim()
            .split("\n")
            .map((s) => JSON.parse(s)),
          [first, finished]
        )
      })
  )

  it.effect(
    "still refuses a malformed or oversized event after valid lines",
    () =>
      Effect.gen(function* () {
        for (const invalid of [
          `{"malformed":"${TOKEN}`,
          { type: "line", line: { text: TOKEN }, cursor: cursor(2) },
          { type: "line", line: line(TOKEN.repeat(40_000)), cursor: cursor(2) },
        ]) {
          const result = yield* kilnOverTime(
            ["logs", ID, "-f", "--json"],
            (request) =>
              queryOf(request).has("after")
                ? notFound
                : log([{ ...first, cursor: cursor(1) }, invalid])
          )
          assert.deepStrictEqual(JSON.parse(result.stdout), first)
          assert.strictEqual(
            JSON.parse(result.stderr).error.code,
            "invalid_response"
          )
          assert.notInclude(result.stderr, TOKEN)
        }
      })
  )

  it.effect("keeps a quiet log through repeated idle disconnects", () =>
    Effect.gen(function* () {
      const connections: Array<ReturnType<typeof streamed>> = []
      const finished = { type: "line", line: line("finished") }
      const running = yield* Effect.forkChild(
        kiln(["logs", ID, "-f", "--json"], (request) => {
          const connection = streamed()
          connections.push(connection)
          connection.send({
            ...first,
            lines: queryOf(request).has("after") ? [] : first.lines,
            cursor: cursor(1),
          })
          return { stream: connection.body }
        })
      )
      // Each connection receives a valid response, then idles for 20 seconds.
      for (let i = 0; i <= 16; i++) {
        while (!connections.length && running.pollUnsafe() === undefined) {
          yield* Effect.promise(() => new Promise((done) => setImmediate(done)))
          yield* TestClock.adjust("1 second")
        }
        const current = connections.shift()
        if (!current) break
        yield* TestClock.adjust("20 seconds")
        if (i < 16) current.disconnect()
        else {
          current.send({ ...finished, cursor: cursor(2) })
          current.end()
        }
      }
      const result = yield* Fiber.join(running)
      assert.strictEqual(result.exitCode, 0, result.stderr)
      assert.deepStrictEqual(
        result.stdout
          .trim()
          .split("\n")
          .map((s) => JSON.parse(s)),
        [first, finished]
      )
    })
  )

  it.effect(
    "stops safely when a quiet log keeps disconnecting without progress",
    () =>
      Effect.gen(function* () {
        const result = yield* kilnOverTime(
          ["logs", ID, "-f", "--json"],
          (request) =>
            log(
              [
                {
                  ...first,
                  lines: queryOf(request).has("after") ? [] : first.lines,
                  cursor: cursor(1),
                },
              ],
              true
            )
        )
        assert.deepStrictEqual(JSON.parse(result.stdout), first)
        assert.strictEqual(result.exitCode, 5)
        assert.strictEqual(
          JSON.parse(result.stderr).error.code,
          "network_error"
        )
        assert.notInclude(result.stderr, TOKEN)
      })
  )
})

describe("kiln console --wait", () => {
  const logLine = (text: string) => ({
    timestamp: "2026-12-09T10:00:00.000Z",
    level: "info",
    text,
  })

  // Like a Relay's, it answers only those following when the command arrives.
  const relayConsole = () => {
    const followers: Array<ReturnType<typeof streamed>> = []
    return {
      answer:
        (reply: ReadonlyArray<string>) =>
        (request: HttpClientRequest.HttpClientRequest): Reply => {
          if (pathOf(request) === `/instances/${ID}/console`) {
            for (const follower of followers) {
              follower.send(
                ...reply.map((text, index) => ({
                  type: "line",
                  cursor: cursor(index + 1),
                  line: logLine(text),
                }))
              )
            }
            return { status: 200, body: { command: "plugins" } }
          }
          const follower = streamed()
          follower.send({
            type: "history",
            cursor: cursor(0),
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

describe("kiln move", () => {
  const RELAY = "b81d02e4f9c3"
  const COPY = "c5e7a19d03f2"
  const MIGRATION = "0b5c8f4e-2d1a-4c3b-9e8f-7a6d5c4b3a21"
  const migration = (fields: Record<string, unknown>) => ({
    id: MIGRATION,
    kind: "app",
    state: "running",
    step: "create",
    part: 1,
    parts: 1,
    receivedBytes: 0,
    totalBytes: null,
    source: { id: ID, name: "web", relay: { id: "d4a1f0c2b9e8", name: "old" } },
    destination: { id: COPY, name: "web", relay: { id: RELAY, name: "new" } },
    error: null,
    ...fields,
  })
  // Hearth answers the move with how it starts, then each status asked for
  // in turn, the last one again once they run out.
  const hearth = (
    statuses: ReadonlyArray<Reply>,
    started: Record<string, unknown> = {}
  ) => {
    let asked = 0
    return (request: HttpClientRequest.HttpClientRequest): Reply => {
      if (pathOf(request) === `/instances/${ID}/move`) {
        return {
          status: 200,
          body: {
            ...migration({}),
            emptyCopy: false,
            notes: ["The copy has its own password."],
            ...started,
          },
        }
      }
      assert.strictEqual(pathOf(request), `/migrations/${MIGRATION}`)
      const reply = statuses[Math.min(asked, statuses.length - 1)]!
      asked += 1
      return reply
    }
  }
  const at = (fields: Record<string, unknown>): Reply => ({
    status: 200,
    body: migration(fields),
  })

  // A status Hearth can't give just now is asked for again.
  it.effect("follows a move until it ends, through a passing outage", () =>
    Effect.gen(function* () {
      const result = yield* kilnOverTime(
        ["move", ID, RELAY, "--json"],
        hearth([
          at({ step: "copy", receivedBytes: 10, totalBytes: 100 }),
          {
            status: 503,
            body: {
              _tag: "CliRelayUnavailable",
              message: "Hearth could not reach the Relay.",
              retryable: true,
              requestId: "6f1c3f6e-3d0b-4a53-9a3e-5b8f1f2c9d10",
            },
          },
          at({ step: "finish" }),
          at({ state: "completed", step: "finish" }),
        ])
      )
      assert.strictEqual(result.exitCode, 0, result.stderr)
      const moved = JSON.parse(result.stdout)
      assert.strictEqual(moved.state, "completed")
      assert.strictEqual(moved.destination.id, COPY)
      assert.deepStrictEqual(moved.notes, ["The copy has its own password."])
    })
  )

  // A database Kiln can't dump is copied empty: its data stays on the old
  // one alone, which must not be offered up for deletion.
  it.effect(
    "never offers the only copy of a database's data for deletion",
    () =>
      Effect.gen(function* () {
        const result = yield* kilnOverTime(
          ["move", ID, RELAY, "--writers-stopped", "--allow-empty"],
          hearth(
            [at({ kind: "database", state: "completed", step: "finish" })],
            {
              kind: "database",
              emptyCopy: true,
            }
          )
        )
        assert.strictEqual(result.exitCode, 0, result.stderr)
        assert.notInclude(result.stdout, "kiln delete")
        assert.include(result.stdout, `kiln power ${ID} start`)
      })
  )

  it.effect("exits 1 saying why a move failed and what it left", () =>
    Effect.gen(function* () {
      const result = yield* kilnOverTime(
        ["move", ID, RELAY, "--json"],
        hearth([
          at({ step: "copy" }),
          at({ state: "cancelling", step: "copy" }),
          at({
            state: "failed",
            step: "copy",
            error: "The new Relay ran out of disk space",
          }),
        ])
      )
      assert.strictEqual(result.exitCode, 1)
      assert.strictEqual(JSON.parse(result.stdout).state, "failed")
      const { error } = JSON.parse(result.stderr)
      assert.strictEqual(error.code, "move_failed")
      assert.include(error.message, "The new Relay ran out of disk space")
      assert.include(error.hint, ID)
      assert.include(error.hint, COPY)
    })
  )
})
