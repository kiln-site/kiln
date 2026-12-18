import { scopeType, type ResourceType } from "@workspace/contracts"
import { Effect } from "effect"
import type { RowDataPacket } from "mysql2/promise"
import type { z } from "zod"
import { Database } from "@/effect/database"
import { InvalidRequestError, StateConflictError } from "@/effect/errors"
import { locateInstanceEffect } from "@/effect/instance-ids"
import {
  policiesInScope,
  publishPolicyChange,
  readPolicies,
  verifyPolicyProof,
} from "@/effect/security-policies"
import {
  grantsAllowPermission,
  isPlatformAdmin,
  listUserGrantsEffect,
  requireRelayPermissionEffect,
  resourceTarget,
} from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { databaseTable as t } from "@/lib/database-config"
import { resourceDirectorySql } from "@/lib/instance-directory"
import {
  effectiveRules,
  requiresTwoFactor,
  policyProof,
  type policyMutation,
  type SecurityPolicy,
} from "@/lib/security-policies"
import { exclusive, shared, resourceKey, relayKey } from "@/operations/lanes"
import {
  operation,
  platformAdministrator,
  signedIn,
} from "@/operations/operation"

const resource = Effect.fn("Policies.resource")(function* (id: string) {
  const location = yield* locateInstanceEffect(id)
  if (
    location.kind === "tunnel" ||
    location.kind === "gateway" ||
    location.kind === "relay"
  )
    return yield* new InvalidRequestError({
      message: "Choose a game server, App or database.",
    })
  const kind = location.kind
  const relayId = location.relayId
  return {
    scope: { resourceId: id, resourceType: scopeType(kind), relayId },
    target: resourceTarget(kind, relayId, id),
  }
})

export const instancePolicies = Effect.fn("Policies.instance")(function* (
  user: AuthenticatedUser,
  id: string
) {
  const { scope, target } = yield* resource(id)
  yield* requireRelayPermissionEffect({
    ...target,
    permission: `${scope.resourceType}.read`,
    user,
  })
  const canManage =
    isPlatformAdmin(user) ||
    grantsAllowPermission(
      yield* listUserGrantsEffect(user.id, scope.relayId),
      "access.policies",
      target
    )
  const scoped = yield* policiesInScope(user.id, [scope])
  const policies = scoped.filter((p) => p.enabled)
  return {
    canManage,
    rules: effectiveRules(policies),
    matches: policies
      .filter(
        (p) =>
          p.deletion || p.access || p.move || p.preventDelete || p.finalBackup
      )
      .map((p) => ({ name: p.name, target: p.target })),
    editable: canManage
      ? scoped.filter((p) => p.target === "resource" && !p.exclude.length)
      : [],
  }
})

export const policyDirectory = Effect.fn("Policies.directory")(function* (
  user: AuthenticatedUser
) {
  yield* platformAdministrator(user)
  const db = yield* Database
  const policies = yield* readPolicies()
  const rows = yield* db.queryRows<
    RowDataPacket & {
      id: string
      name: string
      kind: ResourceType
      relayId: string
    }
  >(
    "policies.instances",
    `SELECT * FROM (${resourceDirectorySql()}) r ORDER BY name`
  )
  const options = (table: string) =>
    db
      .queryRows<RowDataPacket & { id: string; name: string }>(
        "policies.targets",
        `SELECT id,name FROM ${t(table)} ORDER BY name`
      )
      .pipe(Effect.map((items) => items.map(({ id, name }) => ({ id, name }))))
  return {
    policies,
    options: {
      resource: rows.map(({ id, name, kind, relayId }) => ({
        id,
        name,
        kind,
        relayId,
      })),
      relay: yield* options("relay"),
      user: (yield* db.queryRows<
        RowDataPacket & { id: string; name: string; email: string }
      >(
        "policies.accounts",
        `SELECT id,name,email FROM ${t("user")} ORDER BY name`,
        []
      )).map(({ id, name, email }) => ({ id, name, email })),
    },
  }
})

const checkTarget = Effect.fn("Policies.target")(function* (
  user: AuthenticatedUser,
  p: SecurityPolicy,
  skipValidation: boolean
) {
  if (
    p.target === "resource" &&
    !p.exclude.length &&
    !(skipValidation && isPlatformAdmin(user))
  ) {
    const { target, scope } = yield* resource(p.subject)
    yield* requireRelayPermissionEffect({
      ...target,
      permission: "access.policies",
      user,
    })
    return [
      shared(relayKey(scope.relayId)),
      shared(resourceKey(scope.resourceType, scope.relayId, p.subject)),
    ]
  }
  yield* platformAdministrator(user)
  if (skipValidation) return []
  const locks = []
  for (const kind of ["relay", "tag", "user", "resource"] as const) {
    const ids = [
      ...new Set([
        ...[p, ...p.exclude]
          .filter((item) => item.target === kind)
          .map((item) => item.subject),
        // The tags it gives new instances must exist too.
        ...(kind === "tag" ? p.defaultTags : []),
      ]),
    ]
    if (kind === "user" && user.isDevelopmentBypass && ids.includes(user.id))
      ids.splice(ids.indexOf(user.id), 1)
    if (!ids.length) continue
    const db = yield* Database
    const rows = yield* db.queryRows<
      RowDataPacket & { id: string; kind: ResourceType; relayId: string }
    >(
      "policies.target",
      `SELECT ${kind === "resource" ? "id,kind,relayId" : "id"} FROM ${kind === "resource" ? `(${resourceDirectorySql()}) r` : t(kind)} WHERE id IN (${ids.map(() => "?").join(",")})`,
      ids
    )
    if (ids.some((id) => !rows.some((r) => r.id === id)))
      return yield* new InvalidRequestError({
        message: "That target no longer exists.",
      })
    if (kind === "relay") for (const id of ids) locks.push(shared(relayKey(id)))
    if (kind === "resource")
      for (const row of rows)
        locks.push(
          shared(relayKey(row.relayId)),
          shared(resourceKey(row.kind, row.relayId, row.id))
        )
  }
  return locks
})

// CLI limits can only target accounts and exclude individual users.
function cliAccounts(policy: SecurityPolicy) {
  if (policy.target === "user")
    return { where: "user_id=?", ids: [policy.subject] }
  const ids = policy.exclude.map((e) => e.subject)
  return {
    where: ids.length
      ? `user_id NOT IN (${ids.map(() => "?").join(",")})`
      : "TRUE",
    ids,
  }
}

export const changePolicy = operation<
  z.infer<typeof policyMutation> & { headers: Headers }
>()({
  name: "policy.change",
  doing: "Adjusting policies",
  authorize: ({ user, input }) =>
    Effect.gen(function* () {
      const person = yield* signedIn(user)
      const locks = yield* checkTarget(
        person,
        input.policy,
        input.action !== "save"
      )
      return { user: person, locks }
    }),
  // A deletion holds the resource exclusively through policy cleanup.
  locks: ({ context }) => [exclusive("security-policies"), ...context.locks],
  run: ({ context: { user }, input: { policy, action, proof, headers } }) =>
    Effect.gen(function* () {
      const db = yield* Database
      const [previous] = yield* readPolicies({ id: policy.id })
      // Check authority over the stored scope, even on a retarget. An admin
      // can repair a rule after an excluded resource or account disappears.
      if (previous) yield* checkTarget(user, previous, true)
      if (
        (previous?.revision ?? 0) !== policy.revision ||
        (!previous && action !== "save")
      )
        return yield* new StateConflictError({
          message: "The policy changed. Refresh and try again.",
        })
      // Switches only change enabled. Never take rules or the required
      // verification from the submitted copy of a stored policy.
      const saved = {
        ...(action === "save" ? policy : previous!),
        revision: policy.revision + 1,
        enabled:
          action === "save" ? (previous?.enabled ?? true) : action === "enable",
      }
      if (action === "enable") {
        if (requiresTwoFactor(saved) && !user.twoFactorEnabled)
          return yield* new InvalidRequestError({
            message:
              "Turn on two-factor authentication in your account settings first.",
          })
        yield* checkTarget(user, saved, false)
      }
      yield* verifyPolicyProof(
        user,
        policyProof(previous, saved, action, user.twoFactorEnabled),
        proof,
        headers
      )
      if (action === "remove") {
        yield* db.execute(
          "policies.remove",
          `DELETE FROM ${t("security_policy")} WHERE id=?`,
          [policy.id]
        )
        return
      }
      yield* db.transaction("policies.save", (transaction) =>
        Effect.gen(function* () {
          const { id, revision, target, subject, exclude, ...rules } = saved
          const definition = JSON.stringify(rules)
          if (previous) {
            const updated = yield* transaction.execute(
              `UPDATE ${t("security_policy")} SET revision=?,target=?,subject=?,definition=? WHERE id=? AND revision=?`,
              [revision, target, subject, definition, id, previous.revision]
            )
            if (!updated.affectedRows)
              return yield* new StateConflictError({
                message: "The policy changed. Refresh and try again.",
              })
            yield* transaction.execute(
              `DELETE FROM ${t("security_policy_exclusion")} WHERE policy_id=?`,
              [id]
            )
          } else
            yield* transaction.execute(
              `INSERT INTO ${t("security_policy")} (id,revision,target,subject,definition) VALUES (?,?,?,?,?)`,
              [id, revision, target, subject, definition]
            )
          if (exclude.length)
            yield* transaction.execute(
              `INSERT INTO ${t("security_policy_exclusion")} (policy_id,position,target,subject) VALUES ${exclude.map(() => "(?,?,?,?)").join(",")}`,
              exclude.flatMap((e, i) => [id, i, e.target, e.subject])
            )
          // Shorten existing write links from issue time. Lifting the limit never revives a link.
          if (saved.enabled && saved.cliHours !== null) {
            // Upgrading preserves existing expirations. With unchanged
            // hours, only accounts newly brought into scope are affected.
            const current = cliAccounts(saved)
            const previousScope =
              previous?.enabled && previous.cliHours === saved.cliHours
                ? cliAccounts(previous)
                : null
            if (previousScope && !previousScope.ids.length) return
            const limit = saved.cliHours * 3600000
            yield* transaction.execute(
              `UPDATE ${t("cli_credential")} SET expires_at=created_at+?
                WHERE access_mode='full_access' AND revoked_at IS NULL
                  AND (expires_at IS NULL OR expires_at>created_at+?)
                  AND ${current.where}${previousScope ? ` AND NOT (${previousScope.where})` : ""}`,
              [limit, limit, ...current.ids, ...(previousScope?.ids ?? [])]
            )
          }
        })
      )
    }),
  publish: ({ exit }) => {
    if (exit._tag === "Success") publishPolicyChange()
  },
  audit: ({ input }) => ({ kind: "policy", id: input.policy.id }),
})
