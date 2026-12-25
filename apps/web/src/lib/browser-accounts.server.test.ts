import { layer } from "@effect/vitest"
import { Effect } from "effect"
import { expect, vi } from "vite-plus/test"

import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertRows, insertUser, selectRows } from "@/test/seed"

vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`)
vi.stubEnv("KILN_URL", "http://localhost:3000")
vi.stubEnv("KILN_ENVIRONMENT", "prod")

const origin = "http://localhost:3000"
const password = "correct-horse-battery"

// A browser's cookie jar, filled by Better Auth's responses.
class Browser {
  readonly cookies = new Map<string, string>()

  headers(): Headers {
    return new Headers({
      cookie: [...this.cookies]
        .map(([name, value]) => `${name}=${value}`)
        .join("; "),
      origin,
    })
  }

  async request(path: string, body: unknown) {
    const { auth } = await import("@/lib/auth")
    const headers = this.headers()
    headers.set("content-type", "application/json")
    const response = await auth.handler(
      new Request(`${origin}/api/auth${path}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      })
    )
    this.store(response.headers)
    return response
  }

  store(headers: Headers) {
    for (const cookie of headers.getSetCookie()) {
      const [pair] = cookie.split(";")
      const index = pair.indexOf("=")
      const name = pair.slice(0, index)
      const value = pair.slice(index + 1)
      if (value && !/max-age=0/i.test(cookie)) this.cookies.set(name, value)
      else this.cookies.delete(name)
    }
  }

  signIn(email: string) {
    return this.request("/sign-in/email", { email, password })
  }
}

const seedAccount = (id: string) =>
  Effect.gen(function* () {
    const hash = yield* Effect.promise(async () => {
      const { auth } = await import("@/lib/auth")
      return (await auth.$context).password.hash(password)
    })
    const now = new Date()
    yield* insertUser(id, { manuallyVerifiedAt: now, status: "enabled" })
    yield* insertRows("account", {
      id: `credential-${id}`,
      accountId: id,
      providerId: "credential",
      userId: id,
      password: hash,
      createdAt: now,
      updatedAt: now,
    })
  })

describeMysql("browser accounts", () => {
  layer(TestDatabase)((it) => {
    // Session IDs, unlike tokens, are shown to pages, so one must open
    // nothing on a browser that doesn't hold the session it names.
    it.effect(
      "acts as another account only when this browser holds its session",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          yield* seedAccount("alice")
          yield* seedAccount("mallory")
          const victim = new Browser()
          const attacker = new Browser()
          yield* Effect.promise(() => victim.signIn("alice@example.test"))
          yield* Effect.promise(() => attacker.signIn("mallory@example.test"))
          const {
            findBrowserAccountUser,
            listBrowserAccounts,
            switchBrowserAccount,
          } = yield* Effect.promise(
            () => import("@/lib/browser-accounts.server")
          )

          const [alice] = yield* Effect.promise(() =>
            listBrowserAccounts(victim.headers())
          )
          expect(JSON.stringify(alice)).not.toMatch(/token/i)
          const own = yield* Effect.promise(() =>
            findBrowserAccountUser(victim.headers(), alice.sessionId)
          )
          expect(own.id).toBe("alice")

          for (const act of [findBrowserAccountUser, switchBrowserAccount]) {
            yield* Effect.flip(
              Effect.tryPromise(async () => {
                await act(attacker.headers(), alice.sessionId)
              })
            )
          }
          // Better Auth's own endpoints for it stay closed.
          const activated = yield* Effect.promise(() =>
            attacker.request("/multi-session/set-active", {
              sessionToken: "guess",
            })
          )
          expect(activated.status).toBe(404)
        })
    )

    // It asks for nothing but a user ID, so a mistake here would let anyone
    // in as anyone, on installations where nobody would see it offered.
    it.effect("signs in without a password only in development", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        yield* seedAccount("alice")
        const { auth } = yield* Effect.promise(() => import("@/lib/auth"))
        const body = { userId: "alice" }
        const signIn = Effect.tryPromise(() =>
          auth.api.signInForDevelopment({
            headers: new Browser().headers(),
            body,
          })
        )

        yield* Effect.flip(signIn)
        expect(yield* selectRows("session")).toEqual([])

        yield* Effect.acquireRelease(
          Effect.sync(() => vi.stubEnv("KILN_ENVIRONMENT", "dev")),
          () => Effect.sync(() => vi.stubEnv("KILN_ENVIRONMENT", "prod"))
        )
        // Even there, only Kiln's server functions reach it.
        const requested = yield* Effect.promise(() =>
          new Browser().request("/development/sign-in", body)
        )
        expect(requested.status).toBe(404)
        expect(yield* selectRows("session")).toEqual([])

        yield* signIn
        expect(yield* selectRows("session")).toMatchObject([
          { userId: "alice" },
        ])
      })
    )
  })
})
