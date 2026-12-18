import { Effect } from "effect"
import type { RowDataPacket } from "mysql2/promise"
import { databaseTable as t } from "@/lib/database-config"
import {
  effectiveRules,
  matchesPolicyTarget,
  type PolicyScope,
  policySchema,
  type PolicyScopeRef,
  type Verification,
} from "@/lib/security-policies"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { requireAccountPasswordEffect } from "@/lib/auth-password"
import { requireTwoFactorCodeEffect } from "@/lib/auth-two-factor"
import { Database, type DatabaseTransaction } from "./database"
import { publishRealtimeChange } from "@/lib/realtime-source.server"
import {
  AuthenticationError,
  InvalidRequestError,
  PermissionDeniedError,
} from "./errors"

export const readPolicies = Effect.fn("Policies.read")(function* (
  filter?: { id: string } | { subjects: string[] } | "tag"
) {
  const db = yield* Database
  const exclusions = t("security_policy_exclusion")
  let where = ""
  let values: string[] = []
  if (filter === "tag") {
    where = `WHERE p.target='tag' OR EXISTS (SELECT 1 FROM ${exclusions} x WHERE x.policy_id=p.id AND x.target='tag')`
  } else if (filter && "id" in filter) {
    where = "WHERE p.id=?"
    values = [filter.id]
  } else if (filter) {
    values = filter.subjects
    where = `WHERE p.subject='' OR p.subject IN (${values.map(() => "?").join(",")})`
  }
  const rows = yield* db.queryRows<
    RowDataPacket & {
      id: string
      revision: number
      target: string
      subject: string
      definition: string
      excludedTarget: string | null
      excludedSubject: string | null
    }
  >(
    "policies.list",
    `SELECT p.id,p.revision,p.target,p.subject,CAST(p.definition AS CHAR) definition,
       e.target excludedTarget,e.subject excludedSubject
     FROM ${t("security_policy")} p LEFT JOIN ${exclusions} e ON e.policy_id=p.id
     ${where} ORDER BY p.id,e.position`,
    values
  )
  return yield* Effect.try({
    try: () => {
      const policies = new Map<
        string,
        { exclude: { target: string; subject: string }[] }
      >()
      for (const {
        id,
        revision,
        target,
        subject,
        definition,
        excludedTarget,
        excludedSubject,
      } of rows) {
        const policy = policies.get(id) ?? {
          ...JSON.parse(definition),
          id,
          revision,
          target,
          subject,
          exclude: [],
        }
        if (excludedTarget && excludedSubject)
          policy.exclude.push({
            target: excludedTarget,
            subject: excludedSubject,
          })
        policies.set(id, policy)
      }
      return Array.from(policies.values(), (p) => policySchema.parse(p))
    },
    catch: () =>
      new InvalidRequestError({
        message: "A stored policy is invalid. Check the policy configuration.",
      }),
  })
})

// Relays and their resources share the instance ID namespace. Remove
// references before the directory rows disappear, in the caller's transaction.
export const removePolicyReferences = Effect.fn("Policies.removeReferences")(
  function* (tx: DatabaseTransaction, ids: [string, ...string[]]) {
    const policy = t("security_policy")
    const exclusions = t("security_policy_exclusion")
    const placeholders = ids.map(() => "?").join(",")
    const gone = `target IN ('resource','relay') AND subject IN (${placeholders})`
    const removed = yield* tx.execute(
      `DELETE FROM ${policy} WHERE ${gone}`,
      ids
    )
    const updated = yield* tx.execute(
      `UPDATE ${policy} SET revision=revision+1 WHERE id IN (SELECT policy_id FROM ${exclusions} WHERE ${gone})`,
      ids
    )
    if (updated.affectedRows)
      yield* tx.execute(`DELETE FROM ${exclusions} WHERE ${gone}`, ids)
    return !!(removed.affectedRows || updated.affectedRows)
  }
)

export function publishPolicyChange() {
  publishRealtimeChange({
    type: "hearth.invalidate",
    audience: { kind: "authenticated" },
    topics: ["security-policies"],
  })
}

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
  const policies = yield* readPolicies({ subjects })
  const hasTag = (id: string, tag: string) =>
    memberships.some((m) => m.subject_id === id && m.tag_id === tag)
  // Each exclusion is evaluated against the same instance as its target.
  const matches = (ref: PolicyScopeRef, scope?: PolicyScope) =>
    matchesPolicyTarget(ref, userId, scope, hasTag)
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

export const verifyPolicyProof = Effect.fn("Policies.verify")(function* (
  user: AuthenticatedUser,
  check: Verification,
  proof: string,
  headers?: Headers
) {
  if (check === "none") return
  if (check === "twoFactor") {
    if (!headers)
      return yield* new AuthenticationError({
        message:
          "This policy requires a two-factor code. Complete this action in Hearth.",
      })
    return yield* requireTwoFactorCodeEffect(user, proof, headers)
  }
  if (!proof && !user.isDevelopmentBypass)
    return yield* new AuthenticationError({
      message: "This action requires your account password.",
    })
  yield* requireAccountPasswordEffect(user, proof)
})
