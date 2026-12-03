import { randomUUID } from "node:crypto"

import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"

import {
  listAuditEvents,
  recordRelayChangeFinished,
  recordRelayChangeStarted,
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
  })
})
