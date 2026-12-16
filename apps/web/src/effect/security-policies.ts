import { Effect } from "effect"
import type { RowDataPacket } from "mysql2/promise"
import type { PermissionScopeType } from "@workspace/contracts"
import { databaseTable as t } from "@/lib/database-config"
import { effectiveRules, policySchema } from "@/lib/security-policies"
import { Database } from "./database"
import { InvalidRequestError, PermissionDeniedError } from "./errors"

export type PolicyScope = {
  resourceId: string
  relayId: string
  resourceType: PermissionScopeType
}

export const readPolicies = Effect.fn("Policies.read")(function* (
  filter: string,
  values: string[]
) {
  const db = yield* Database
  const rows = yield* db.queryRows<RowDataPacket & { definition: string }>(
    "policies.list",
    `SELECT CAST(definition AS CHAR) AS definition FROM ${t("security_policy")} WHERE ${filter} ORDER BY id`,
    values
  )
  return yield* Effect.try({
    try: () =>
      rows.map((row) => policySchema.parse(JSON.parse(row.definition))),
    catch: () =>
      new InvalidRequestError({
        message: "A stored policy is invalid. Check the policy configuration.",
      }),
  })
})

// A user target follows the actor. Resource targets never change the
// account's other instances or the lifetime of a link to the whole account.
export const matchingPolicies = Effect.fn("Policies.match")(function* (
  userId: string,
  scopes: readonly PolicyScope[] = []
) {
  const clauses = ["target='accounts'", "(target='user' AND subject=?)"]
  const values = [userId]
  for (const scope of scopes) {
    clauses.push("(target='relay' AND subject=?)")
    values.push(scope.relayId)
    if (scope.resourceType === "relay") continue
    clauses.push(
      "target='all'",
      "(target='resource' AND subject=?)",
      "(target='kind' AND subject=?)",
      `(target='tag' AND subject IN (SELECT tag_id FROM ${t("tag_member")} WHERE subject_id=?))`
    )
    values.push(scope.resourceId, scope.resourceType, scope.resourceId)
  }
  return yield* readPolicies(clauses.join(" OR "), values)
})

export const deletionRules = Effect.fn("Policies.delete")(function* (
  userId: string,
  scope: PolicyScope,
  backup: boolean,
  credentialId?: string | null
) {
  const rules = effectiveRules(yield* matchingPolicies(userId, [scope]))
  if (rules.preventDelete)
    return yield* new PermissionDeniedError({
      message: "A policy prevents deleting this instance.",
    })
  if (rules.finalBackup && !backup)
    return yield* new PermissionDeniedError({
      message: "A policy requires a final backup before deletion.",
    })
  if (rules.deletion === "creator") {
    if (!credentialId) return "password"
    const db = yield* Database
    const [created] = yield* db.queryRows(
      "policies.creator",
      `SELECT 1 FROM ${t("instance_id")} WHERE id=? AND creator_credential_id=?`,
      [scope.resourceId, credentialId]
    )
    return created ? "none" : "password"
  }
  return rules.deletion
})
