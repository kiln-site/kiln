import { layer } from "@effect/vitest"
import { relayControlProtocolVersion } from "@workspace/contracts"
import { Clock, Effect, Layer, Schedule } from "effect"
import { TestClock } from "effect/testing"
import { afterAll, expect, vi } from "vite-plus/test"

import { disposeAppRuntime } from "@/effect/runtime"
import { startDurableOperation } from "@/operations/durable"
import { loadOperation } from "@/operations/records"
import { operationsAtRest } from "@/operations/test/at-rest"
import { testOperationsEngine } from "@/operations/test/engine"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertRelay, insertUser } from "@/test/seed"
import { scheduledKilnUpdate } from "./schedule-kiln-update.server"

const installed = vi.hoisted(() => new Map<string, string>())
vi.mock("@/lib/relay-connection", async (original) => ({
  ...(await original<typeof import("@/lib/relay-connection")>()),
  relayJournal: async () => ({ clientId: "hearth", journalId: "journal" }),
  relayRpc: async (
    relay: { id: string },
    operation: string,
    payload: { targets: Array<{ version: string }> }
  ) => {
    if (operation === "operation.get") return { status: "unknown" }
    if (operation !== "relay.update.apply")
      throw new Error("Unexpected request")
    for (const target of payload.targets)
      installed.set(relay.id, target.version)
    return []
  },
}))
afterAll(() => disposeAppRuntime())

// Who started the update: an administrator's schedule, by their role, or
// Hearth itself, for Kiln's own Update Kiln automation.
const runAfterRestart = (role: string | null, version: string) =>
  Effect.gen(function* () {
    installed.clear()
    yield* resetDatabase
    if (role) yield* insertUser("owner", { role, emailVerifiedAt: new Date(1) })
    yield* insertRelay("host")
    yield* insertRelay("remote")
    const actorId = role ? "owner" : null
    const id = yield* startDurableOperation(
      scheduledKilnUpdate,
      {
        actorId,
        aliases: [],
        previousVersion: "0.0.1",
        expiresAt: (yield* Clock.currentTimeMillis) + 60_000,
        batches: [
          {
            relayId: "host",
            targets: [
              { component: "hearth", targetContainer: "hearth" },
              { component: "relay", targetContainer: "relay" },
            ],
          },
          {
            relayId: "remote",
            targets: [{ component: "relay", targetContainer: "relay" }],
          },
        ],
        manifest: {
          channel: "stable",
          commit: "a".repeat(40),
          compatibility: { relayProtocol: relayControlProtocolVersion },
          components: {
            hearth: {
              digest: `sha256:${"b".repeat(64)}`,
              image: "ghcr.io/kiln-site/hearth",
            },
            relay: {
              digest: `sha256:${"c".repeat(64)}`,
              image: "ghcr.io/kiln-site/relay",
            },
          },
          publishedAt: "2026-01-01T00:00:00Z",
          schemaVersion: 1,
          version,
        },
      },
      { actorId }
    )
    return yield* loadOperation(id).pipe(
      Effect.repeat({
        schedule: Schedule.spaced("50 millis"),
        until: (record) => !!record && operationsAtRest([record]),
      })
    )
  }).pipe(TestClock.withLive)

describeMysql("scheduled Kiln updates after Hearth replacement", () => {
  layer(
    testOperationsEngine(scheduledKilnUpdate.layer).pipe(
      Layer.provideMerge(TestDatabase)
    )
  )((it) => {
    it.effect(
      "continues only the remaining Relays on the intended release",
      () =>
        Effect.gen(function* () {
          const version = import.meta.env.VITE_KILN_VERSION
          expect((yield* runAfterRestart("admin", version))?.state).toBe(
            "succeeded"
          )
          expect(installed).toEqual(new Map([["remote", version]]))
        })
    )
    it.effect("continues Kiln's own update with no administrator", () =>
      Effect.gen(function* () {
        const version = import.meta.env.VITE_KILN_VERSION
        expect((yield* runAfterRestart(null, version))?.state).toBe("succeeded")
        expect(installed).toEqual(new Map([["remote", version]]))
      })
    )
    it.effect(
      "keeps Relays in place on a different release or after the administrator loses access",
      () =>
        Effect.gen(function* () {
          expect((yield* runAfterRestart("admin", "99.99.99"))?.state).toBe(
            "failed"
          )
          expect(installed.size).toBe(0)
          expect(
            (yield* runAfterRestart("user", import.meta.env.VITE_KILN_VERSION))
              ?.state
          ).toBe("failed")
          expect(installed.size).toBe(0)
        })
    )
  })
})
