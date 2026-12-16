import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import type { Migration } from "@/effect/migrations"
import { databaseTable as t } from "@/lib/database-config"

// Stable IDs make retries safe. Never exempt members of an existing tag
// just because it happens to have the same name.
const tag = "9698700d-957e-4dcd-a1c4-fee60f8b742e"
const defaults = {
  revision: 1,
  subject: "",
  move: null,
  access: null,
  finalBackup: false,
  preventDelete: false,
}
export const passwordPolicy = {
  ...defaults,
  id: "303af33e-7b48-4e62-b013-4b57c6f71c74",
  name: "Require password on delete",
  target: "all",
  deletion: "password",
  cliHours: null,
  exclude: [{ target: "tag", subject: tag }],
}
const writePolicy = {
  ...defaults,
  id: "7709f37c-59e4-4095-8f10-2d2e8098054f",
  name: "Limit CLI write access",
  target: "accounts",
  deletion: null,
  cliHours: 720,
  exclude: [],
}
export const policyDefaults: Migration = {
  id: 131,
  name: "policy_defaults",
  run: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const [existing] = yield* sql.unsafe(
      `SELECT id FROM ${t("tag")} WHERE id=?`,
      [tag]
    )
    if (!existing) {
      let name = "Temp"
      for (
        let i = 2;
        (yield* sql.unsafe(`SELECT id FROM ${t("tag")} WHERE name=?`, [name]))
          .length;
        i++
      )
        name = "Temp " + i
      yield* sql.unsafe(`INSERT INTO ${t("tag")} (id,name) VALUES (?,?)`, [
        tag,
        name,
      ])
    }
    for (const p of [passwordPolicy, writePolicy]) {
      yield* sql.unsafe(
        `INSERT INTO ${t("security_policy")} (id,revision,target,subject,definition) VALUES (?,1,?,?,?) ON DUPLICATE KEY UPDATE id=id`,
        [p.id, p.target, p.subject, JSON.stringify(p)]
      )
    }
    yield* sql.unsafe(
      `UPDATE ${t("cli_credential")} SET expires_at=created_at+2592000000 WHERE access_mode='full_access' AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>created_at+2592000000)`
    )
  }),
}
