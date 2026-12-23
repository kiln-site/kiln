import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"

import {
  loadPersistedRelay,
  persistPairedRelayEffect,
  updatePersistedRelay,
} from "@/lib/relay-registry"
import type { ControlRoute } from "@/lib/relay-routes"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertRelay, insertUser, selectRows } from "@/test/seed"

const pairedRelay = {
  browserOrigin: "https://relay.example.com",
  clientActions: "[]",
  clientId: "client-id",
  clientPrivateKeyCiphertext: "new-ciphertext",
  clientPublicKey: "client-public-key",
  clientRole: "full_access" as const,
  createdBy: "creator",
  creatorUserId: "creator",
  expectedExisting: false,
  fingerprint: "relay-fingerprint",
  hostname: "relay.example.com",
  id: "relay-id",
  name: "Relay",
  port: 443,
  relayCaCertificate: null,
  relayPublicKey: "relay-public-key",
  useTls: true,
}

interface RelayRow {
  created_by: string | null
  client_private_key_ciphertext: string
  enabled: number
  issuer_generation: number
}

const relayRows = Effect.map(selectRows<RelayRow>("relay"), (rows) =>
  rows.map((row) => ({
    createdBy: row.created_by,
    ciphertext: row.client_private_key_ciphertext,
    enabled: Boolean(row.enabled),
    issuerGeneration: Number(row.issuer_generation),
  }))
)

const existingRelay = (createdBy: string) =>
  insertRelay("relay-id", {
    created_by: createdBy,
    client_private_key_ciphertext: "old-ciphertext",
    enabled: false,
    issuer_generation: 3,
  })

const unchanged = (createdBy: string) => [
  {
    createdBy,
    ciphertext: "old-ciphertext",
    enabled: false,
    issuerGeneration: 3,
  },
]

describeMysql("Relay pairing persistence", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "preserves alternate routes and disabled addresses when re-pairing",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          yield* existingRelay("creator")
          const id = pairedRelay.id
          const controlRoutes: ControlRoute[] = [
            {
              id: "b8070c49-e9de-44a2-91fc-e961618a716f",
              enabled: true,
              hostname: "other.example.com",
              port: 4100,
            },
            { id: "relay", enabled: true },
            { id: "hearth", enabled: false },
          ]
          yield* Effect.tryPromise(() =>
            updatePersistedRelay({ id, controlRoutes, canRestrict: true })
          )
          yield* persistPairedRelayEffect({
            ...pairedRelay,
            expectedExisting: true,
            controlDial: "relay",
          })
          const saved = yield* Effect.promise(() => loadPersistedRelay(id))
          assert.deepStrictEqual(saved?.controlRoutes, controlRoutes)
          assert.strictEqual(saved?.controlDial, "hearth")
          yield* Effect.flip(
            Effect.tryPromise(() =>
              updatePersistedRelay({
                id,
                canRestrict: true,
                controlRoutes: controlRoutes.map((route) => ({
                  ...route,
                  enabled: false,
                })),
              })
            )
          )
        })
    )

    it.effect(
      "keeps a restricted direction across stale settings edits and re-pairing",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          yield* existingRelay("creator")
          const id = pairedRelay.id
          const change = (
            controlDial: "hearth" | "relay",
            controlFallback: boolean,
            canRestrict: boolean
          ) =>
            Effect.tryPromise(() =>
              updatePersistedRelay({
                id,
                controlDial,
                controlFallback,
                canRestrict,
              })
            )
          yield* Effect.flip(change("hearth", false, false))
          const locked = yield* change("hearth", false, true)
          assert.isFalse(locked.controlFallback)
          yield* Effect.flip(change("hearth", true, false))
          yield* Effect.flip(change("relay", true, false))
          yield* Effect.flip(change("relay", false, false))
          yield* persistPairedRelayEffect({
            ...pairedRelay,
            expectedExisting: true,
            controlDial: "relay",
          })
          const [row] = yield* selectRows<{
            control_dial: string
            control_fallback: number
          }>("relay")
          assert.strictEqual(row?.control_dial, "hearth")
          assert.isFalse(Boolean(row?.control_fallback))
        })
    )

    it.effect("keeps a Relay out of uptime checks when it's paired again", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        yield* persistPairedRelayEffect({ ...pairedRelay, uptimeChecks: false })
        const checks = () =>
          Effect.promise(async () => {
            const relay = await loadPersistedRelay(pairedRelay.id)
            return relay?.uptimeChecks
          })
        assert.isFalse(yield* checks())
        yield* persistPairedRelayEffect({
          ...pairedRelay,
          expectedExisting: true,
          uptimeChecks: true,
        })
        assert.isFalse(yield* checks())
      })
    )

    it.effect("shares only an administrator's Relay, and only for one", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        yield* insertUser("admin", { role: "admin", status: "enabled" })
        yield* insertUser("customer")
        yield* insertRelay("relay-kiln", { created_by: "admin" })
        yield* insertRelay("relay-theirs", { created_by: "customer" })
        const share = (id: string, canRestrict: boolean) =>
          Effect.tryPromise(() =>
            updatePersistedRelay({ id, canRestrict, uptimePool: true })
          )
        yield* Effect.flip(share("relay-kiln", false))
        yield* Effect.flip(share("relay-theirs", false))
        yield* Effect.flip(share("relay-theirs", true))
        assert.isTrue((yield* share("relay-kiln", true)).uptimePool)
        // Turning its checks off ends it, and turning them on isn't sharing.
        const check = (uptimeChecks: boolean) =>
          Effect.promise(() =>
            updatePersistedRelay({
              canRestrict: false,
              id: "relay-kiln",
              uptimeChecks,
            })
          )
        yield* check(false)
        assert.isFalse((yield* check(true)).uptimePool)
      })
    )

    it.effect("repairs a creator's Relay in place and rotates its issuer", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        yield* existingRelay("creator")

        yield* persistPairedRelayEffect({
          ...pairedRelay,
          expectedExisting: true,
        })

        assert.deepEqual(yield* relayRows, [
          {
            createdBy: "creator",
            ciphertext: "new-ciphertext",
            enabled: true,
            issuerGeneration: 4,
          },
        ])
      })
    )

    it.effect("rejects a repair when committed ownership differs", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        yield* existingRelay("another-user")

        yield* Effect.flip(
          persistPairedRelayEffect({ ...pairedRelay, expectedExisting: true })
        )

        assert.deepEqual(yield* relayRows, unchanged("another-user"))
      })
    )

    it.effect("rejects pairing when committed Relay state changed", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        yield* existingRelay("creator")

        yield* Effect.flip(persistPairedRelayEffect(pairedRelay))
        assert.deepEqual(yield* relayRows, unchanged("creator"))

        yield* resetDatabase
        yield* Effect.flip(
          persistPairedRelayEffect({ ...pairedRelay, expectedExisting: true })
        )
        assert.deepEqual(yield* relayRows, [])
      })
    )
  })
})
