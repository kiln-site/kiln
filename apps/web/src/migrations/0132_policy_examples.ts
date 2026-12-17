import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import type { Migration } from "@/effect/migrations"
import { databaseTable as t } from "@/lib/database-config"

// Only the tag created by migration 131 is disposable, even if it was renamed.
const tempTag = "9698700d-957e-4dcd-a1c4-fee60f8b742e"
const example = {
  revision: 1,
  enabled: false,
  target: "all",
  subject: "",
  exclude: [],
  deletion: null,
  move: null,
  access: null,
  finalBackup: false,
  preventDelete: false,
  cliHours: null,
}

export const policyExamples: Migration = {
  id: 132,
  name: "policy_examples",
  run: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const examples = [
      {
        ...example,
        id: "d8f73415-5ef8-4bb7-acab-e46db60a0176",
        name: "Agent cleanup",
        target: "tag",
        subject: tempTag,
        deletion: "creator",
      },
      {
        ...example,
        id: "4c4760e5-c94b-464e-94d3-bc0b15438d1d",
        name: "Back up before deletion",
        finalBackup: true,
        exclude: [{ target: "kind", subject: "app" }],
      },
      {
        ...example,
        id: "dc7448f2-9db8-4a08-87f2-b49486e8d18f",
        name: "Require 2FA for access changes",
        target: "accounts",
        access: "twoFactor",
      },
      {
        ...example,
        id: "899ac7a6-4eff-4003-822d-4cc706a42789",
        name: "Verify moves",
        move: "password",
      },
    ]
    for (const policy of examples) {
      if (
        policy.target === "tag" &&
        !(yield* sql.unsafe(`SELECT id FROM ${t("tag")} WHERE id=?`, [
          policy.subject,
        ])).length
      )
        continue
      yield* sql.unsafe(
        `INSERT INTO ${t("security_policy")} (id,revision,target,subject,definition) VALUES (?,1,?,?,?) ON DUPLICATE KEY UPDATE id=id`,
        [policy.id, policy.target, policy.subject, JSON.stringify(policy)]
      )
    }
  }),
}
