import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"

import {
  readInstallationUsageEffect,
  recordInstallationMilestonesEffect,
} from "@/effect/installation-usage"
import { databaseTableName } from "@/lib/database-config"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertInstance, insertRelay } from "@/test/seed"

const now = Date.UTC(2026, 11, 9, 12)

const recordedMilestones = Effect.gen(function* () {
  const usage = yield* readInstallationUsageEffect()
  return yield* recordInstallationMilestonesEffect(usage.milestones)
})

describeMysql("installation usage milestones", () => {
  layer(TestDatabase)((it) => {
    it.effect("keeps a milestone reached after what showed it is gone", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        yield* TestClock.setTime(now)
        yield* insertRelay("a00000000001", { last_connected_at: now })
        yield* insertRelay("a00000000002", { last_connected_at: now })
        yield* insertInstance("a00000000001", "b00000000001")

        const reached = yield* recordedMilestones
        assert.isTrue(reached.second_relay_joined)
        assert.isTrue(reached.first_instance_created)

        const sql = yield* SqlClient.SqlClient
        yield* sql`DELETE FROM ${sql(databaseTableName("instance"))}`
        yield* sql`DELETE FROM ${sql(databaseTableName("relay"))}
                    WHERE id = 'a00000000002'`
        const usage = yield* readInstallationUsageEffect()
        assert.isFalse(usage.milestones.second_relay_joined)
        assert.isFalse(usage.milestones.first_instance_created)

        const kept = yield* recordInstallationMilestonesEffect(usage.milestones)
        assert.isTrue(kept.second_relay_joined)
        assert.isTrue(kept.first_instance_created)
        assert.isTrue(kept.relay_connected)
        assert.isFalse(kept.first_backup_completed)
      })
    )

    it.effect("doesn't count a game server whose creation never finished", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        yield* TestClock.setTime(now)
        yield* insertRelay("a00000000001", { last_connected_at: now })
        yield* insertInstance("a00000000001", "b00000000001", {
          provisioning_reserved_until: now + 60_000,
        })

        const reached = yield* recordedMilestones
        assert.isTrue(reached.relay_connected)
        assert.isFalse(reached.first_instance_created)
      })
    )
  })
})
