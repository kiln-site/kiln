import { expect, layer } from "@effect/vitest"
import { Effect } from "effect"
import { afterEach, vi } from "vite-plus/test"

import { Database } from "@/effect/database"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertRelay, selectRows } from "@/test/seed"

// The Relay control channel is the only external boundary here.
const relay = vi.hoisted(() => ({ rpc: vi.fn() }))
vi.mock("@/lib/relay-connection", () => ({
  relayBrowserAuthorizationConnected: () => true,
  relayRpc: relay.rpc,
}))

import {
  acknowledgeAuthorizationDeliveryEffect,
  synchronizeRelayIssuerGeneration,
} from "./authorization-delivery"
import { advanceAuthorizationRevisionEffect } from "./authorization-revision"

interface RelayGenerationRow {
  id: string
  issuer_generation: number
  acknowledged_issuer_generation: number
}

interface DeliveryRow {
  scope_id: string
  desired_revision: number
  acknowledged_revision: number
}

const generation = (id: string) =>
  Effect.map(selectRows<RelayGenerationRow>("relay"), (rows) => {
    const row = rows.find((row) => row.id === id)
    return [
      Number(row?.issuer_generation),
      Number(row?.acknowledged_issuer_generation),
    ]
  })

const deliveries = Effect.map(
  selectRows<DeliveryRow>("authorization_delivery"),
  (rows) =>
    Object.fromEntries(
      rows.map((row) => [
        row.scope_id,
        [Number(row.desired_revision), Number(row.acknowledged_revision)],
      ])
    )
)

const relayWithGeneration = (
  id: string,
  issuer: number,
  acknowledged: number
) =>
  insertRelay(id, {
    issuer_generation: issuer,
    acknowledged_issuer_generation: acknowledged,
  })

afterEach(() => {
  relay.rpc.mockReset()
})

describeMysql("authorization delivery", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "advances past a Relay that rolled back so older capabilities stay invalid",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          yield* relayWithGeneration("relay-one", 9, 9)
          relay.rpc.mockImplementation(
            async (
              _relay,
              _method,
              input: { minimumIssuerGeneration: number }
            ) => ({
              issuerGeneration: input.minimumIssuerGeneration,
              items: [],
            })
          )

          const current = yield* Effect.promise(() =>
            synchronizeRelayIssuerGeneration("relay-one", 5)
          )

          expect(current).toBe(10)
          expect(yield* generation("relay-one")).toEqual([10, 10])
        })
    )

    it.effect(
      "keeps a change to deliver until its Relay has that very change",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          yield* relayWithGeneration("relay-one", 3, 3)
          const database = yield* Database
          const change = (instanceId: string) =>
            database.transaction("test", (transaction) =>
              advanceAuthorizationRevisionEffect(transaction, {
                targets: [
                  {
                    relayId: "relay-one",
                    scope: { instanceId, kind: "instance" },
                  },
                ],
                userId: "user",
              })
            )
          yield* change("alpha")
          const sent = yield* change("beta")
          // Beta's access changes again while the Relay answers.
          const later = yield* change("beta")

          yield* database.transaction("test", (transaction) =>
            acknowledgeAuthorizationDeliveryEffect(transaction, "relay-one", {
              issuerGeneration: 4,
              items: ["alpha", "beta"].map((instanceId) => ({
                minimumRevision: sent.revision,
                scope: { instanceId, kind: "instance" as const },
                subject: "user",
              })),
            })
          )

          expect(later.revision).toBeGreaterThan(sent.revision)
          expect(yield* deliveries).toEqual({
            beta: [later.revision, sent.revision],
          })
        })
    )
  })
})
