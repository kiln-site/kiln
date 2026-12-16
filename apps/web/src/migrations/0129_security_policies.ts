import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import type { Migration } from "@/effect/migrations"
import { databaseTable as t } from "@/lib/database-config"

export const securityPolicies: Migration = {
  id: 129,
  name: "security_policies",
  run: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS ${t("security_policy")} (
      id char(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
      revision int unsigned NOT NULL,
      target varchar(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      subject varchar(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
      definition json NOT NULL,
      KEY (target,subject)
    )`)
  }),
}
