import { Effect } from "effect"
import { SqlClient } from "effect/sql"

import type { Migration } from "@/effect/migrations"
import { databaseTableName } from "@/lib/database-config"

// The accounts on a source whose pushes deploy apps on their own, and
// whether its repositories' maintainers do too. Each account is named by its
// provider and the ID that provider gives it, which outlives a rename, so a
// source on another provider adds rows, not columns. A push by anyone else
// is recorded as a skipped deployment. Maintainers are trusted unless a
// source says otherwise, existing sources included, so a push by someone who
// can only write to a repository no longer deploys on its own. Every
// statement is safe to run again.
export const sourceTrustedAccounts: Migration = {
  id: 104,
  name: "source_trusted_accounts",
  run: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const table = databaseTableName("source_trusted_account")
    const connection = databaseTableName("github_connection")
    const deployment = databaseTableName("deployment")
    yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS \`${table}\` (
  \`connection_id\` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  \`provider\` varchar(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  \`account_id\` varchar(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  \`login\` varchar(255) NOT NULL,
  \`added_by\` varchar(36) NOT NULL,
  \`created_at\` bigint unsigned NOT NULL,
  PRIMARY KEY (\`connection_id\`,\`provider\`,\`account_id\`),
  CONSTRAINT \`${table}_connection_fk\` FOREIGN KEY (\`connection_id\`) REFERENCES \`${connection}\` (\`id\`) ON DELETE CASCADE
)`)
    const [maintainers] = yield* sql<{ count: number }>`
      SELECT COUNT(*) AS count FROM information_schema.columns
       WHERE table_schema = DATABASE() AND table_name = ${connection}
         AND column_name = 'trust_maintainers'
    `
    if (Number(maintainers?.count ?? 0) === 0) {
      yield* sql.unsafe(`ALTER TABLE \`${connection}\`
        ADD COLUMN \`trust_maintainers\` tinyint(1) NOT NULL DEFAULT '1' AFTER \`suspended\``)
    }
    yield* sql.unsafe(`ALTER TABLE \`${deployment}\`
      MODIFY \`status\` enum('running','succeeded','failed','unknown','skipped') NOT NULL`)
  }),
}
