import { assert, layer } from "@effect/vitest"
import {
  CliAuthentication,
  CliChanges,
  CliRequests,
} from "@workspace/contracts"
import { Effect, Layer, Option, Schema, type Tracer } from "effect"
import { HttpRouter, HttpServer } from "effect/http"
import {
  HttpApi,
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
} from "effect/http-api"
import { afterAll, vi } from "vite-plus/test"

import { PermissionDeniedError } from "@/effect/errors"
import { appRequestContext, disposeAppRuntime } from "@/effect/runtime"
import { askCliApi, insertCliCredential } from "@/test/cli-api"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertUser } from "@/test/seed"

import { refusals } from "./errors.server"
import { CliApiMiddlewareLive } from "./middleware.server"

// Before the imports above load Better Auth, which reads it.
vi.hoisted(() => vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`))
afterAll(() => disposeAppRuntime())

const verified = { emailVerifiedAt: new Date(Date.UTC(2026, 0, 1)) }
const secret = "database password hunter2 at 10.0.0.5"
const spanRequestIds: Array<string> = []

// Two endpoints no CLI has, run through Hearth's own middleware: one that
// breaks, and one that changes something.
class ProbeApi extends HttpApiGroup.make("probe")
  .add(HttpApiEndpoint.get("breaks", "/breaks", { success: Schema.String }))
  .add(HttpApiEndpoint.get("refuses", "/refuses", { success: Schema.String }))
  .add(
    HttpApiEndpoint.post("changes", "/changes", {
      success: Schema.String,
    }).middleware(CliChanges)
  ) {}
class TestApi extends HttpApi.make("test")
  .add(ProbeApi)
  .middleware(CliAuthentication)
  .middleware(CliRequests)
  .prefix("/api/cli/v2") {}

const probe = Effect.promise(async () => {
  const services = await appRequestContext()
  const { handler } = HttpRouter.toWebHandler(
    HttpApiBuilder.layer(TestApi).pipe(
      Layer.provide(
        HttpApiBuilder.group(TestApi, "probe", (handlers) =>
          handlers
            .handle("breaks", () => Effect.die(new Error(secret)))
            .handle("refuses", () =>
              Effect.gen(function* () {
                // The request ID its endpoint's span carries.
                let span: Tracer.Span | undefined = yield* Effect.currentSpan
                while (span && !span.name.startsWith("CliApi.")) {
                  const parent: Tracer.AnySpan | undefined =
                    Option.getOrUndefined(span.parent)
                  span = parent?._tag === "Span" ? parent : undefined
                }
                spanRequestIds.push(
                  String(span?.attributes.get("kiln.cli.request_id"))
                )
                return yield* new PermissionDeniedError({ message: "No" })
              }).pipe(refusals)
            )
            .handle("changes", () => Effect.succeed("changed"))
        )
      ),
      Layer.provide(CliApiMiddlewareLive),
      Layer.provide(HttpServer.layerServices),
      Layer.provide(Layer.succeedContext(services))
    ),
    { disableLogger: true }
  )
  return (path: string, token: string, method = "GET") =>
    Effect.promise(async () => {
      const response = await handler(
        new Request(`https://hearth.test/api/cli/v2${path}`, {
          headers: { authorization: `Bearer ${token}` },
          method,
        }),
        services
      )
      return { status: response.status, text: await response.text() }
    })
})

describeMysql("the CLI API's authentication", () => {
  layer(TestDatabase)((it) => {
    it.effect("refuses a request without a credential it knows", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        yield* insertUser("person", verified)
        const revoked = yield* insertCliCredential("person", {
          revokedAt: Date.UTC(2026, 0, 2),
        })

        for (const token of [undefined, "kiln_cli_unknown", revoked.token]) {
          const answer = yield* askCliApi("/whoami", token ? { token } : {})
          assert.strictEqual(answer.status, 401)
          assert.strictEqual(answer.body?._tag, "CliUnauthenticated")
          assert.isString(answer.body?.requestId)
        }
      })
    )

    it.effect("refuses an account that is disabled or unverified", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        yield* insertUser("disabled", { ...verified, status: "disabled" })
        yield* insertUser("unverified")

        for (const person of ["disabled", "unverified"]) {
          const { token } = yield* insertCliCredential(person)
          const answer = yield* askCliApi("/whoami", { token })
          assert.strictEqual(answer.status, 403)
          assert.strictEqual(answer.body?._tag, "CliForbidden")
        }
      })
    )

    it.effect("answers a read-only credential's reads", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        yield* insertUser("person", verified)
        const { id, token } = yield* insertCliCredential("person", {
          mode: "read_only",
        })

        const answer = yield* askCliApi("/whoami", { token })

        assert.strictEqual(answer.status, 200)
        assert.deepStrictEqual(answer.body, {
          credential: { id, mode: "read_only" },
          user: { email: "person@example.test", id: "person", name: "person" },
        })
      })
    )

    it.effect("refuses a read-only credential anything that changes", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        yield* insertUser("person", verified)
        const readOnly = yield* insertCliCredential("person", {
          mode: "read_only",
        })
        const full = yield* insertCliCredential("person")
        const ask = yield* probe

        const refused = yield* ask("/changes", readOnly.token, "POST")
        assert.strictEqual(refused.status, 403)
        assert.strictEqual(JSON.parse(refused.text)._tag, "CliForbidden")
        const changed = yield* ask("/changes", full.token, "POST")
        assert.strictEqual(changed.status, 200)
      })
    )

    // Each request draws its own ID, which its error and its span both
    // carry, so a CLI's report finds its trace.
    it.effect("names each request's error and span with its own ID", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        yield* insertUser("person", verified)
        const { token } = yield* insertCliCredential("person")
        const ask = yield* probe
        spanRequestIds.length = 0

        const answers = [
          yield* ask("/refuses", token),
          yield* ask("/refuses", token),
        ]

        const requestIds = answers.map(
          ({ text }) => JSON.parse(text).requestId as string
        )
        assert.notStrictEqual(requestIds[0], requestIds[1])
        assert.deepStrictEqual(spanRequestIds, requestIds)
      })
    )

    it.effect("answers a defect as unexpected, without its cause", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        yield* insertUser("person", verified)
        const { token } = yield* insertCliCredential("person")
        const ask = yield* probe

        const answer = yield* ask("/breaks", token)

        assert.strictEqual(answer.status, 500)
        const body = JSON.parse(answer.text)
        assert.strictEqual(body._tag, "CliUnexpected")
        assert.isString(body.requestId)
        assert.notInclude(answer.text, "hunter2")
        assert.notInclude(answer.text, "10.0.0.5")
      })
    )
  })
})
