import { createHmac } from "node:crypto"

import { assert, layer } from "@effect/vitest"
import {
  createServerEntry,
  getResponseHeaders,
} from "@tanstack/react-start/server"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { vi } from "vite-plus/test"

import { auth } from "@/lib/auth"
import { getCurrentUser } from "@/server/auth"
import { databaseTableName } from "@/lib/database-config"
import {
  publishRealtimeChange,
  type RealtimeSourceChange,
} from "@/lib/realtime-source.server"
import { Route } from "@/routes/api.account-status"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertRows, insertUser } from "@/test/seed"

// Better Auth reads its keyring when `@/lib/auth` is imported.
vi.hoisted(() => {
  vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`)
})

const day = 24 * 60 * 60 * 1_000
const token = "target-session-token"

// The browser cookie for a session, signed as Better Auth signs its own.
const sessionCookie = Effect.promise(() => auth.$context).pipe(
  Effect.map(({ authCookies, secret }) => {
    const signature = createHmac("sha256", secret)
      .update(token)
      .digest("base64")
    const value = encodeURIComponent(`${token}.${signature}`)
    return `${authCookies.sessionToken.name}=${value}`
  })
)

// A live /api/account-status stream, opened by the target's own request.
const openStatusStream = (cookie: string) =>
  Effect.promise(async () => {
    const request = new Request("http://hearth.test/api/account-status", {
      headers: { cookie },
    })
    const handlers = Route.options.server?.handlers as {
      GET: (context: { request: Request }) => Promise<Response>
    }
    const response = await createServerEntry({
      fetch: (request) => handlers.GET({ request }),
    }).fetch(request)
    const reader = response.body?.getReader()
    if (!reader) throw new Error("The status stream has no body")
    await reader.read()
    return reader
  })

// Another user's request publishing a change, held open until the stream has
// finished reacting. The race is real without the hold: a response that left
// first would simply look clean.
const publishFromAnotherRequest = (
  change: RealtimeSourceChange,
  reader: ReadableStreamDefaultReader<Uint8Array>
) =>
  Effect.promise(async () => {
    let cookies: ReadonlyArray<string> = []
    await createServerEntry({
      fetch: async () => {
        publishRealtimeChange(change)
        await reader.read()
        cookies = getResponseHeaders().getSetCookie()
        return new Response(null)
      },
    }).fetch(new Request("http://hearth.test/_serverFn/publisher"))
    return cookies
  })

const seedTarget = Effect.gen(function* () {
  yield* resetDatabase
  yield* insertUser("target")
  yield* insertRows("session", {
    id: "target-session",
    token,
    userId: "target",
    expiresAt: new Date(Date.now() + 7 * day),
    createdAt: new Date(),
    updatedAt: new Date(),
  })
})

describeMysql("realtime request isolation", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "a new page load sees session revocation even with the same cookie",
      () =>
        Effect.gen(function* () {
          yield* seedTarget
          const header = yield* sessionCookie
          const page = createServerEntry({
            fetch: async () => {
              const users = await Promise.all([
                getCurrentUser(),
                getCurrentUser(),
              ])
              return Response.json(users.map((user) => user?.id ?? null))
            },
          })
          const load = (cookie: string) =>
            Effect.promise(async () => {
              const response = await page.fetch(
                new Request("http://hearth.test/backups/runs", {
                  headers: { cookie },
                })
              )
              return response.json()
            })
          const [signedIn, anonymous] = yield* Effect.all(
            [load(header), load("")],
            { concurrency: 2 }
          )
          assert.deepStrictEqual(signedIn, ["target", "target"])
          assert.deepStrictEqual(anonymous, [null, null])

          const sql = yield* SqlClient.SqlClient
          yield* sql`DELETE FROM ${sql(databaseTableName("session"))} WHERE id = 'target-session'`
          assert.deepStrictEqual(yield* load(header), [null, null])
        })
    )

    it.effect("keeps a refreshed session off the publisher's response", () =>
      Effect.gen(function* () {
        yield* seedTarget
        const cookie = yield* sessionCookie
        const reader = yield* openStatusStream(cookie)

        // The stream's own first lookup renewed the session; make it due again
        // so the lookup a change triggers refreshes it.
        const sql = yield* SqlClient.SqlClient
        yield* sql`
          UPDATE ${sql(databaseTableName("session"))}
          SET expiresAt = ${new Date(Date.now() + 5 * day)}
          WHERE id = 'target-session'
        `

        const cookies = yield* publishFromAnotherRequest(
          {
            reauthenticate: false,
            type: "access.changed",
            userIds: ["target"],
          },
          reader
        )

        assert.deepStrictEqual(cookies, [])
        yield* Effect.promise(() => reader.cancel())
      })
    )
  })
})
