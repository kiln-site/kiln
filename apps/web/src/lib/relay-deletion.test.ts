import { randomUUID } from "node:crypto"
import { readPolicies } from "@/effect/security-policies"
import { seedPolicy } from "@/migrations/0132_security_policies"
import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import * as TestClock from "effect/testing/TestClock"

import { deletePersistedRelayEffect } from "@/lib/relay-registry"
import { loadSchedules } from "@/server/schedule-deployment.server"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import {
  insertGrant,
  insertInstance,
  insertRelay,
  insertRows,
  selectRows,
} from "@/test/seed"

const invitation = (
  id: string,
  relayId: string,
  acceptedAt: number | null
) => ({
  id,
  token_hash: id.padEnd(64, "0"),
  email: `${id}@example.test`,
  relay_id: relayId,
  invited_by: "admin",
  expires_at: 10_000,
  accepted_at: acceptedAt,
  created_at: 0,
})

const network = (id: string) => ({
  id: id.padEnd(12, "0"),
  deletion_requested_at: 1,
  cleanup_attempts: 5,
  cleanup_next_attempt_at: 99_999,
  cleanup_last_error: "Relay unreachable",
  created_at: 0,
  updated_at: 0,
})

const deployment = (networkId: string, relayId: string) => ({
  id: `${networkId.slice(0, 4)}${relayId.slice(-4)}`.padEnd(12, "0"),
  tunnel_id: networkId.padEnd(12, "0"),
  relay_id: relayId,
  state: "{}",
  cleanup_next_attempt_at: 0,
  observed_at: 0,
  updated_at: 0,
})

describeMysql("Relay deletion", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "removes policies and exclusions for the Relay and its instances together",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          const relay = "a".repeat(12),
            instance = "b".repeat(12),
            kept = "c".repeat(12)
          yield* insertRelay(relay)
          yield* insertRelay(kept)
          yield* insertInstance(relay, instance)
          const base = {
            id: randomUUID(),
            name: "Protected",
            revision: 1,
            target: "all",
            subject: "",
            deletion: "password",
            move: null,
            access: null,
            cliHours: null,
            finalBackup: false,
            preventDelete: false,
            exclude: [],
          }
          const removed = [
            { target: "relay", subject: relay },
            { target: "resource", subject: instance },
          ]
          for (const ref of removed)
            yield* seedPolicy({ ...base, ...ref, id: randomUUID() })
          const remaining = { target: "relay", subject: kept }
          yield* seedPolicy({ ...base, exclude: [...removed, remaining] })
          yield* deletePersistedRelayEffect(relay)
          const policies = yield* readPolicies()
          assert.deepEqual(
            policies.map((p) => p.id),
            [base.id]
          )
          assert.deepEqual(policies[0]!.exclude, [remaining])
          assert.isAbove(policies[0]!.revision, base.revision)
        })
    )
    it.effect(
      "revokes pending access, releases network cleanup, and removes only that Relay",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          yield* insertRelay("relay-one")
          yield* insertRelay("relay-two")
          yield* insertInstance("relay-one", "instance-one")
          yield* insertRows("invitation", [
            invitation("pending", "relay-one", null),
            invitation("accepted", "relay-one", 5),
            invitation("elsewhere", "relay-two", null),
          ])
          yield* insertGrant({
            userId: "user",
            relayId: "relay-one",
            resourceType: "instance",
            resourceId: "instance-one",
          })
          yield* insertGrant({
            userId: "user",
            relayId: "relay-two",
            resourceType: "relay",
            resourceId: "relay-two",
          })
          // A deleting network held only by this Relay can finish cleanup; one
          // still deployed elsewhere keeps waiting on that Relay.
          yield* insertRows("tunnel", [network("solo"), network("shared")])
          yield* insertRows("tunnel_gateway", [
            deployment("solo", "relay-one"),
            deployment("shared", "relay-one"),
            deployment("shared", "relay-two"),
          ])

          const day = (instance_id: string) => ({
            instance_id,
            span: "day",
            starts_at: 0,
            up_checks: 1,
            down_checks: 0,
            latency_ms_sum: 0,
            latency_checks: 0,
          })
          yield* insertRows("uptime_bucket", [
            day("relay-one"),
            day("instance-one"),
            day("relay-two"),
          ])

          yield* TestClock.setTime(1_000)
          yield* deletePersistedRelayEffect("relay-one")

          const uptime = yield* selectRows<{ instance_id: string }>(
            "uptime_bucket"
          )
          assert.deepEqual(
            uptime.map((row) => row.instance_id),
            ["relay-two"]
          )
          const relays = yield* selectRows<{ id: string }>("relay")
          assert.deepEqual(
            relays.map((row) => row.id),
            ["relay-two"]
          )
          assert.deepEqual(yield* selectRows("instance"), [])
          const grants = yield* selectRows<{ relay_id: string }>("access_grant")
          assert.deepEqual(
            grants.map((row) => row.relay_id),
            ["relay-two"]
          )
          const invitations = yield* selectRows<{
            id: string
            revoked_at: number | null
          }>("invitation")
          assert.deepEqual(
            Object.fromEntries(
              invitations.map((row) => [
                row.id,
                row.revoked_at === null ? null : Number(row.revoked_at),
              ])
            ),
            { accepted: null, elsewhere: null, pending: 1_000 }
          )
          const networks = yield* selectRows<{
            id: string
            cleanup_attempts: number
            cleanup_next_attempt_at: number
            cleanup_last_error: string | null
          }>("tunnel")
          assert.deepEqual(
            Object.fromEntries(
              networks.map((row) => [
                row.id.replace(/0+$/u, ""),
                [
                  row.cleanup_attempts,
                  Number(row.cleanup_next_attempt_at),
                  row.cleanup_last_error,
                ],
              ])
            ),
            {
              shared: [5, 99_999, "Relay unreachable"],
              solo: [0, 1_000, null],
            }
          )
          const deployments = yield* selectRows<{ relay_id: string }>(
            "tunnel_gateway"
          )
          assert.deepEqual(
            deployments.map((row) => row.relay_id),
            ["relay-two"]
          )
        })
    )

    it.effect(
      "leaves schedules that still have targets loadable, and deletes the rest",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          const relayA = "a".repeat(12)
          const relayB = "b".repeat(12)
          yield* insertRelay(relayA)
          yield* insertRelay(relayB)
          const appA = { id: "1".repeat(12), relayId: relayA }
          const appB = { id: "2".repeat(12), relayId: relayB }
          const keyA = `${relayA}:app:${appA.id}`
          const schedule = (
            id: string,
            apps: ReadonlyArray<{ id: string; relayId: string }>
          ) =>
            Effect.gen(function* () {
              yield* insertRows("schedule", {
                cron_expression: "0 0 * * *",
                created_at: 0,
                created_by: "user",
                id,
                name: id,
                revision: 1,
                updated_at: 0,
              })
              yield* insertRows(
                "schedule_target",
                apps.map((app) => ({
                  created_at: 0,
                  relay_id: app.relayId,
                  schedule_id: id,
                  target_id: app.id,
                  target_kind: "app",
                  target_name: app.id,
                }))
              )
              // A command run only on the App on Relay A, in its web
              // service.
              yield* insertRows("schedule_action", {
                action_config: JSON.stringify({
                  authorizedTargets: 2,
                  command: "./migrate",
                  id: `${id.slice(0, -12)}a00000000001`,
                  services: { [keyA]: "web" },
                  targetKeys: [keyA],
                  type: "console_command",
                }),
                action_type: "console_command",
                created_at: 0,
                id: `${id.slice(0, -12)}a00000000001`,
                position: 0,
                schedule_id: id,
              })
            })
          const both = "5d8f43a2-6a0e-4d36-9c11-3b1f4f5e2a10"
          const onlyA = "6d8f43a2-6a0e-4d36-9c11-3b1f4f5e2a10"
          yield* schedule(both, [appA, appB])
          yield* schedule(onlyA, [appA])
          assert.strictEqual((yield* Effect.promise(loadSchedules)).length, 2)

          yield* deletePersistedRelayEffect(relayA)

          const schedules = yield* Effect.promise(loadSchedules)
          assert.deepEqual(
            schedules.map(({ actions, id, targets }) => ({
              actions,
              id,
              targets: targets.map((target) => target.id),
            })),
            [
              {
                actions: [
                  {
                    authorizedTargets: 2,
                    command: "./migrate",
                    id: "5d8f43a2-6a0e-4d36-9c11-a00000000001",
                    targetKeys: [],
                    type: "console_command",
                  },
                ],
                id: both,
                targets: [appB.id],
              },
            ]
          )
        })
    )

    it.effect(
      "moves All instances to another Relay with the steps that name it",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          const relayA = "a".repeat(12)
          const relayB = "b".repeat(12)
          yield* insertRelay(relayA)
          yield* insertRelay(relayB)
          const id = "7d8f43a2-6a0e-4d36-9c11-3b1f4f5e2a10"
          const actionId = "7d8f43a2-6a0e-4d36-9c11-a00000000001"
          yield* insertRows("schedule", {
            cron_expression: "15 */3 * * *",
            created_at: 0,
            created_by: "user",
            id,
            name: "Updates",
            revision: 1,
            updated_at: 0,
          })
          yield* insertRows("schedule_target", {
            created_at: 0,
            relay_id: relayA,
            schedule_id: id,
            target_id: relayA,
            target_kind: "all",
            target_name: "All instances",
          })
          yield* insertRows("schedule_action", {
            action_config: JSON.stringify({
              id: actionId,
              targetKeys: [`${relayA}:all:${relayA}`],
              type: "check_updates",
            }),
            action_type: "check_updates",
            created_at: 0,
            id: actionId,
            position: 0,
            schedule_id: id,
          })

          yield* deletePersistedRelayEffect(relayA)

          const [schedule] = yield* Effect.promise(loadSchedules)
          assert.deepEqual(
            schedule && {
              actions: schedule.actions,
              cron: schedule.cron,
              targets: schedule.targets.map(({ id, kind, relayId }) => ({
                id,
                kind,
                relayId,
              })),
            },
            {
              actions: [
                {
                  id: actionId,
                  targetKeys: [`${relayB}:all:${relayB}`],
                  type: "check_updates",
                },
              ],
              cron: "15 */3 * * *",
              targets: [{ id: relayB, kind: "all", relayId: relayB }],
            }
          )
        })
    )
  })
})
