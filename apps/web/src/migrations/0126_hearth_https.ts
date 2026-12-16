import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import type { Migration } from "@/effect/migrations"
import { databaseTable as t } from "@/lib/database-config"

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
    // Have the ordinary DNS worker replace old chains, including on
    // disconnected gateways when they come back. Never contact a Relay here.
    yield* sql.unsafe(`UPDATE ${t("tunnel_gateway")} g
      JOIN ${t("tunnel")} t ON t.id = g.tunnel_id
      SET g.dns_pending=1, g.dns_next_attempt_at=0
      WHERE t.https_root IS NOT NULL`)
  }),
}
