import { layer } from "@effect/vitest"
import { Effect } from "effect"
import { afterAll, expect, vi } from "vite-plus/test"

import type { PublicKilnRelease } from "@/effect/github-releases"
import { disposeAppRuntime } from "@/effect/runtime"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertRelay } from "@/test/seed"
import { inspectKilnForUpdate } from "./updates"

// Hearth's own container is on `host`; both Relays run an older release
// from the stable tag, and only `host` sees Hearth's container.
vi.mock("@/lib/relay-connection", async (original) => ({
  ...(await original<typeof import("@/lib/relay-connection")>()),
  relayRpc: async (
    relay: { id: string },
    operation: string,
    payload: { container?: string }
  ) => {
    if (operation !== "relay.system.inspect")
      throw new Error("Unexpected request")
    if (payload.container !== undefined) {
      if (relay.id !== "host") throw new Error("No such container")
      return {
        component: "hearth",
        container: payload.container,
        currentImage: "ghcr.io/kiln-site/hearth:latest",
        currentVersion: "0.1.0",
        eligible: true,
        reason: null,
      }
    }
    return {
      component: "relay",
      container: "kiln-relay",
      currentImage: "ghcr.io/kiln-site/relay:latest",
      currentVersion: "0.1.0",
      eligible: true,
      reason: null,
    }
  },
}))
afterAll(() => disposeAppRuntime())

const feed: Array<PublicKilnRelease> = [
  {
    aliases: [],
    channel: "stable",
    manifestUrl: "https://example.test/v0.2.0/release-manifest.json",
    name: "v0.2.0",
    notes: null,
    publishedAt: "2026-07-24T00:00:00.000Z",
    tag: "v0.2.0",
    url: "https://example.test/v0.2.0",
    version: "0.2.0",
  },
]

describeMysql("Kiln's unattended update plan", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "refuses before replacing anything when a Relay can't be updated",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          yield* insertRelay("host", { enabled: true })
          // Paired read-only: Hearth may inspect it, not update it.
          yield* insertRelay("remote", {
            client_role: "read_only",
            enabled: true,
          })
          const refused = yield* Effect.promise(() =>
            inspectKilnForUpdate(null, feed).then(
              () => null,
              (cause: Error) => cause.message
            )
          )
          expect(refused).toMatch(/remote: Hearth isn't allowed to update it/)
        })
    )
  })
})
