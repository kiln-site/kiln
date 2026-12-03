import { randomUUID } from "node:crypto"

import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"

import {
  listAuditEvents,
  recordRelayChangeFinished,
  recordRelayChangeStarted,
  settleRelayChange,
} from "@/lib/hearth-audit.server"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"

const relayId = "1".repeat(12)
const instanceId = "a".repeat(12)

describeMysql("Hearth audit", () => {
  layer(TestDatabase)((it) => {
    it.effect("records who changed what, and how it went", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        const operationId = randomUUID()
        // A CLI credential's ID, as Hearth issues them.
        const credentialId = randomUUID()
        const started = recordRelayChangeStarted({
          operation: "instance.action",
          operationId,
          payload: {
            action: "restart",
            id: instanceId,
            kind: "instance",
            // Secrets in a payload never reach the audit.
            password: "hunter2",
          },
          relayId,
          subject: `cli/${credentialId}/user-1`,
        })
        yield* started
        // The connection dropped before its Relay had it. A durable step
        // sends it again under its ID: it is the one change still, by who
        // it named, and pending again, so how it goes this time is kept.
        yield* recordRelayChangeFinished({ operationId, outcome: "not_run" })
        yield* started
        const [pending, ...others] = yield* listAuditEvents({ limit: 10 })
        assert.strictEqual(pending?.outcome, "pending")
        assert.lengthOf(others, 0)

        yield* recordRelayChangeFinished({
          errorCode: "operation_failed",
          operationId,
          outcome: "failed",
        })
        // A settled change keeps its outcome.
        yield* recordRelayChangeFinished({ operationId, outcome: "succeeded" })

        const events = yield* listAuditEvents({
          limit: 10,
          target: { id: instanceId, kind: "instance" },
        })
        assert.strictEqual(events.length, 1)
        assert.deepInclude(events[0], {
          action: "instance.action",
          actor: {
            credentialId,
            kind: "cli",
            userId: "user-1",
          },
          details: { action: "restart", kind: "instance" },
          errorCode: "operation_failed",
          operationId,
          outcome: "failed",
          relayId,
          target: { id: instanceId, kind: "instance" },
        })
      })
    )

    // A durable step sends one change more than once, and learns of an
    // earlier send from its Relay's journal. What each send wrote of
    // itself can say less than is known, or land late: the step settles
    // the change's record itself, and nothing a send writes undoes that.
    it.effect(
      "keeps what a durable step settled over what a send could only guess",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          const outcomeOf = (operationId: string) =>
            listAuditEvents({ limit: 10 }).pipe(
              Effect.map(
                (events) =>
                  events.find((event) => event.operationId === operationId)
                    ?.outcome
              )
            )
          const start = (operationId: string) =>
            recordRelayChangeStarted({
              operation: "instance.delete",
              operationId,
              payload: { instanceId },
              relayId,
              subject: "user-1",
            })
          const finish = (
            operationId: string,
            outcome: "failed" | "not_run" | "succeeded" | "unknown"
          ) => recordRelayChangeFinished({ operationId, outcome })

          // Sent again before the first try's write landed, and Hearth
          // stopped before the second try's did: the step's own stands.
          const resent = randomUUID()
          yield* start(resent)
          yield* start(resent)
          yield* finish(resent, "not_run")
          yield* settleRelayChange({
            operationId: resent,
            outcome: "succeeded",
          })
          yield* finish(resent, "unknown")
          assert.strictEqual(yield* outcomeOf(resent), "succeeded")

          // A first try written as failed that its Relay never had, sent
          // again after a restart, went through.
          const refused = randomUUID()
          yield* start(refused)
          yield* finish(refused, "failed")
          yield* start(refused)
          yield* finish(refused, "succeeded")
          assert.strictEqual(yield* outcomeOf(refused), "failed")
          yield* settleRelayChange({
            operationId: refused,
            outcome: "succeeded",
          })
          assert.strictEqual(yield* outcomeOf(refused), "succeeded")

          // Its reply was lost, and its Relay's journal says it was
          // withdrawn before it ran: it didn't run, whatever a late write
          // of the send says.
          const withdrawn = randomUUID()
          yield* start(withdrawn)
          yield* finish(withdrawn, "unknown")
          yield* settleRelayChange({
            errorCode: "operation_withdrawn",
            operationId: withdrawn,
            outcome: "not_run",
          })
          yield* finish(withdrawn, "unknown")
          assert.strictEqual(yield* outcomeOf(withdrawn), "not_run")
        })
    )
  })
})
