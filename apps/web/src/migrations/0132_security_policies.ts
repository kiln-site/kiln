import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import type { Migration } from "@/effect/migrations"
import { databaseTable as t } from "@/lib/database-config"

export const securityPolicies: Migration = {
  id: 132,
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
    yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS ${t("security_policy_exclusion")} (
      policy_id char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      position int unsigned NOT NULL,
      target varchar(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      subject varchar(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
      PRIMARY KEY (policy_id, position),
      KEY (target,subject),
      FOREIGN KEY (policy_id) REFERENCES ${t("security_policy")}(id) ON DELETE CASCADE
    )`)
  }),
}

// Freeze the storage format here so later edits to the policy writer cannot
// change how these migrations seed rules and their ordered exceptions.
export const seedPolicy = Effect.fnUntraced(function* ({
  id,
  revision,
  target,
  subject,
  exclude,
  ...rules
}: {
  id: string
  revision: number
  target: string
  subject: string
  exclude: readonly { target: string; subject: string }[]
  [rule: string]: unknown
}) {
  const sql = yield* SqlClient.SqlClient
  yield* sql.unsafe(
    `INSERT INTO ${t("security_policy")} (id,revision,target,subject,definition) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE id=id`,
    [id, revision, target, subject, JSON.stringify(rules)]
  )
  for (const [position, ref] of exclude.entries())
    yield* sql.unsafe(
      `INSERT INTO ${t("security_policy_exclusion")} (policy_id,position,target,subject) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE policy_id=policy_id`,
      [id, position, ref.target, ref.subject]
    )
})
