import { layer } from "@effect/vitest"
import {
  kilnImageRepository,
  relayControlProtocolVersion,
} from "@workspace/contracts"
import { Effect } from "effect"
import { afterAll, expect, vi } from "vite-plus/test"

import type { PublicKilnRelease } from "@/effect/github-releases"
import { disposeAppRuntime } from "@/effect/runtime"
import { kilnGitRepository } from "@/lib/environment"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertRelay } from "@/test/seed"
import { inspectKilnForUpdate } from "./updates"

// The nightly v0.2.0 was promoted from: its image runs as this version.
const promotedFrom = "0.2.0-nightly.20260723.120000"
// What each Relay runs, 0.1.0 unless a test says otherwise.
const running = vi.hoisted(() => new Map<string, string>())
vi.mock("@/effect/github-releases", async (original) => {
  const { Effect } = await import("effect")
  return {
    ...(await original<typeof import("@/effect/github-releases")>()),
    kilnReleaseManifestEffect: () =>
      Effect.sync(() => ({
        channel: "stable" as const,
        commit: "a".repeat(40),
        compatibility: { relayProtocol: relayControlProtocolVersion },
        components: {
          hearth: {
            digest: `sha256:${"b".repeat(64)}`,
            image: kilnImageRepository("hearth", kilnGitRepository()),
          },
          relay: {
            digest: `sha256:${"c".repeat(64)}`,
            image: kilnImageRepository("relay", kilnGitRepository()),
          },
        },
        imageVersion: promotedFrom,
        publishedAt: "2026-07-24T00:00:00.000Z",
        schemaVersion: 1 as const,
        version: "0.2.0",
      })),
  }
})

// Hearth's own container is on `host`; the Relays run from the stable tag,
// and only `host` sees Hearth's container.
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
      currentVersion: running.get(relay.id) ?? "0.1.0",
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
          running.clear()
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

    it.effect(
      "leaves Relays already running the promoted build as they are",
      () =>
        Effect.gen(function* () {
          running.clear()
          yield* resetDatabase
          yield* insertRelay("host", { enabled: true })
          yield* insertRelay("remote", { enabled: true })
          running.set("host", promotedFrom)
          running.set("remote", promotedFrom)
          const current = yield* Effect.promise(() =>
            inspectKilnForUpdate(null, feed)
          )
          expect(current.batches).toEqual([])
          running.delete("host")
          const behind = yield* Effect.promise(() =>
            inspectKilnForUpdate(null, feed)
          )
          expect(behind.batches).toEqual([
            {
              relayId: "host",
              targets: [{ component: "relay", targetContainer: "kiln-relay" }],
            },
          ])
        })
    )
  })
})
