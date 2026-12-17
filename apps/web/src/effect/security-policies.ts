import { Effect } from "effect"
import type { RowDataPacket } from "mysql2/promise"
import type { PermissionScopeType } from "@workspace/contracts"
import { databaseTable as t } from "@/lib/database-config"
import {
  effectiveRules,
  policySchema,
  type PolicyScopeRef,
} from "@/lib/security-policies"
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
export const policiesInScope = Effect.fn("Policies.inScope")(function* (
  userId: string,
  scopes: readonly PolicyScope[] = []
) {
  const db = yield* Database
  const ids = scopes
    .filter((s) => s.resourceType !== "relay")
    .map((s) => s.resourceId)
  const memberships = ids.length
    ? yield* db.queryRows<
        RowDataPacket & { subject_id: string; tag_id: string }
      >(
        "policies.tags",
        `SELECT subject_id,tag_id FROM ${t("tag_member")} WHERE subject_id IN (${ids.map(() => "?").join(",")})`,
        ids
      )
    : []
  const subjects = [
    userId,
    ...ids,
    ...scopes.flatMap((s) => [s.relayId, s.resourceType]),
    ...memberships.map((m) => m.tag_id),
  ]
  const policies = yield* readPolicies(
    `subject='' OR subject IN (${subjects.map(() => "?").join(",")})`,
    subjects
  )
  // Evaluate the inclusion and exclusions against the same instance. An
  // exempt member of a batch must never exempt its protected neighbours.
  function matches(ref: PolicyScopeRef, scope?: PolicyScope) {
    switch (ref.target) {
      case "accounts":
        return true
      case "user":
        return ref.subject === userId
      case "relays":
        return !!scope
      case "relay":
        return scope?.relayId === ref.subject
      case "all":
        return !!scope && scope.resourceType !== "relay"
      case "kind":
        return scope?.resourceType === ref.subject
      case "resource":
        return scope?.resourceId === ref.subject
      case "tag":
        return memberships.some(
          (m) => m.subject_id === scope?.resourceId && m.tag_id === ref.subject
        )
    }
  }
  const actions = scopes.length ? scopes : [undefined]
  return policies.filter((p) =>
    actions.some((s) => matches(p, s) && !p.exclude.some((e) => matches(e, s)))
  )
})

export const matchingPolicies = Effect.fn("Policies.match")(function* (
  userId: string,
  scopes: readonly PolicyScope[] = []
) {
  return (yield* policiesInScope(userId, scopes)).filter((p) => p.enabled)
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
      message:
        "A policy requires a final backup. To delete a group, delete this instance separately first.",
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
