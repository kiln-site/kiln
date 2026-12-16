import { createHmac, X509Certificate } from "node:crypto"
import { assert, layer } from "@effect/vitest"
import { createServerEntry } from "@tanstack/react-start/server"
import { Effect } from "effect"
import { afterAll, vi } from "vite-plus/test"

import { disposeAppRuntime } from "@/effect/runtime"
import { tunnelIssuerEffect, tunnelRootEffect } from "@/effect/tunnel-https"
import { createTunnelDefinitionEffect } from "@/effect/tunnels"
import { auth } from "@/lib/auth"
import { Route } from "@/routes/api.tunnels.$tunnelId.trust.$file"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertRows, insertUser } from "@/test/seed"

vi.hoisted(() => {
  vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`)
})

afterAll(() => disposeAppRuntime())

const tunnelId = "a".repeat(12)

const download = (userId: string, file = "kiln.crt") =>
  Effect.promise(async () => {
    const { authCookies, secret } = await auth.$context
    const signature = createHmac("sha256", secret)
      .update(userId)
      .digest("base64")
    const cookie =
      authCookies.sessionToken.name +
      "=" +
      encodeURIComponent(userId + "." + signature)
    const request = new Request(
      `http://hearth.test/api/tunnels/${tunnelId}/trust/${file}`,
      {
        headers: userId ? { cookie } : {},
      }
    )
    const handlers = Route.options.server?.handlers as {
      GET: (context: {
        params: { tunnelId: string; file: string }
      }) => Promise<Response>
    }
    const response = await createServerEntry({
      fetch: () => handlers.GET({ params: { tunnelId, file } }),
    }).fetch(request)
    return {
      status: response.status,
      body: Buffer.from(await response.arrayBuffer()),
    }
  })

describeMysql("tunnel trust downloads", () => {
  layer(TestDatabase)((it) => {
    it.effect("only serves the root to an eligible viewer of the tunnel", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        for (const userId of ["owner", "stranger", "unverified"]) {
          yield* insertUser(userId, {
            emailVerifiedAt: userId === "unverified" ? null : new Date(),
          })
          yield* insertRows("session", {
            id: userId,
            userId,
            token: userId,
            expiresAt: new Date(Date.now() + 7 * 86400000),
            createdAt: new Date(),
            updatedAt: new Date(),
          })
        }
        yield* createTunnelDefinitionEffect(
          {
            brickSource: "https://bricks.test/tailscale.yml",
            domains: ["kiln"],
            id: tunnelId,
            name: "Home",
          },
          { clientId: "tailscale-client", scopes: [], tags: ["tag:kiln"] },
          "tailscale-client-secret-0123456789",
          "owner"
        )
        yield* tunnelIssuerEffect(tunnelId)
        const root = yield* tunnelRootEffect(tunnelId)
        assert.isNotNull(root)
        const der = new X509Certificate(root!).raw
        const allowed = yield* download("owner")
        assert.equal(allowed.status, 200)
        assert.deepStrictEqual(allowed.body, der)
        for (const [userId, file, status] of [
          ["", "kiln.crt", 401],
          ["unverified", "kiln.mobileconfig", 401],
          ["stranger", "kiln.crt", 404],
          ["stranger", "kiln.mobileconfig", 404],
          ["owner", "invalid", 404],
        ] as const) {
          const refused = yield* download(userId, file)
          assert.equal(refused.status, status, userId + " " + file)
          assert.isFalse(refused.body.includes(der))
          assert.isFalse(refused.body.includes(der.toString("base64")))
        }
      })
    )
  })
})
