import { Clock, Effect } from "effect"
import { SqlClient } from "effect/sql"
import type { Migration } from "@/effect/migrations"
import { databaseTable as t, databaseTableName } from "@/lib/database-config"

export const hearthHttps: Migration = {
  id: 126,
  name: "hearth_https",
  run: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS ${t("hearth_https")} (
      id TINYINT NOT NULL PRIMARY KEY,
      certificate TEXT NOT NULL,
      key_ciphertext TEXT NOT NULL
    )`)
    const [column] = yield* sql`SELECT 1 FROM information_schema.columns
      WHERE table_schema=DATABASE() AND table_name=${databaseTableName("tunnel")} AND column_name='https_approved'`
    if (!column)
      yield* sql.unsafe(`ALTER TABLE ${t("tunnel")}
        ADD COLUMN https_approved BOOLEAN NOT NULL DEFAULT FALSE`)
    // An old per-tunnel enrollment never approved a Relay Creator's
    // choice of names for every device on this Hearth.
    yield* sql.unsafe(`UPDATE ${t("tunnel")} t
      JOIN ${t("user")} u ON u.id=t.owner_id
      SET t.https_approved=1 WHERE u.role='admin' AND u.status='enabled'`)
    // Have the ordinary DNS worker replace old chains, including on
    // disconnected gateways when they come back. Never contact a Relay here.
    yield* sql.unsafe(
      `UPDATE ${t("tunnel_gateway")} g
      JOIN ${t("tunnel")} t ON t.id = g.tunnel_id
      SET g.dns_pending=1, g.dns_next_attempt_at=?
      WHERE t.https_root IS NOT NULL`,
      [yield* Clock.currentTimeMillis]
    )
  }),
}
