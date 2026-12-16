import { publishRealtimeChange } from "@/lib/realtime-source.server"
import { scopeType, type ResourceType } from "@workspace/contracts"
import { Effect } from "effect"
import type { RowDataPacket } from "mysql2/promise"
import type { z } from "zod"
import { Database } from "@/effect/database"
import { InvalidRequestError, StateConflictError } from "@/effect/errors"
import { locateInstanceEffect } from "@/effect/instance-ids"
import { matchingPolicies, readPolicies } from "@/effect/security-policies"
import {
  grantsAllowPermission,
  isPlatformAdmin,
  listUserGrantsEffect,
  requireRelayPermissionEffect,
  resourceTarget,
} from "@/lib/access-control"
import { requireAccountPasswordEffect } from "@/lib/auth-password"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { requireTwoFactorCodeEffect } from "@/lib/auth-two-factor"
import { databaseTable as t } from "@/lib/database-config"
import { resourceDirectorySql } from "@/lib/instance-directory"
import {
  effectiveRules,
  type policyMutation,
  type SecurityPolicy,
  typeLabels,
} from "@/lib/security-policies"
import { exclusive } from "@/operations/lanes"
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
  const policies = yield* matchingPolicies(user.id, [scope])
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
      ? policies.filter((p) => p.target === "resource" && !p.exclude.length)
      : [],
  }
})

export const policyDirectory = Effect.fn("Policies.directory")(function* (
  user: AuthenticatedUser
) {
  yield* platformAdministrator(user)
  const db = yield* Database
  const policies = yield* readPolicies("1=1", [])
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
      kind: Object.entries(typeLabels).map(([id, name]) => ({ id, name })),
      relay: yield* options("relay"),
      tag: yield* options("tag"),
      user: (yield* db.queryRows<
        RowDataPacket & { id: string; name: string; email: string }
      >(
        "policies.accounts",
        `SELECT id,name,email FROM ${t("user")} ORDER BY name`,
        []
      )).map(({ id, name, email }) => ({ id, name, email })),
      all: [],
      accounts: [],
      relays: [],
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
    const { target } = yield* resource(p.subject)
    yield* requireRelayPermissionEffect({
      ...target,
      permission: "access.policies",
      user,
    })
    return
  }
  yield* platformAdministrator(user)
  if (skipValidation) return
  for (const kind of ["relay", "tag", "user", "resource"] as const) {
    const ids = [
      ...new Set(
        [p, ...p.exclude]
          .filter((item) => item.target === kind)
          .map((item) => item.subject)
      ),
    ]
    if (kind === "user" && user.isDevelopmentBypass && ids.includes(user.id))
      ids.splice(ids.indexOf(user.id), 1)
    if (!ids.length) continue
    const db = yield* Database
    const rows = yield* db.queryRows<RowDataPacket & { id: string }>(
      "policies.target",
      `SELECT id FROM ${kind === "resource" ? `(${resourceDirectorySql()}) r` : t(kind)} WHERE id IN (${ids.map(() => "?").join(",")})`,
      ids
    )
    if (ids.some((id) => !rows.some((r) => r.id === id)))
      return yield* new InvalidRequestError({
        message: "That target no longer exists.",
      })
  }
})

export const changePolicy = operation<
  z.infer<typeof policyMutation> & { headers: Headers }
>()({
  name: "policy.change",
  doing: "Adjusting policies",
  authorize: ({ user, input }) =>
    Effect.gen(function* () {
      const person = yield* signedIn(user)
      yield* checkTarget(person, input.policy, input.remove)
      return person
    }),
  locks: () => [exclusive("security-policies")],
  run: ({ context: user, input: { policy, remove, proof, headers } }) =>
    Effect.gen(function* () {
      const db = yield* Database
      const [previous] = yield* readPolicies("id=?", [policy.id])
      // Check authority over the stored scope, even on a retarget. An admin
      // can repair a rule after an excluded resource or account disappears.
      if (previous) yield* checkTarget(user, previous, true)
      if (
        (previous?.revision ?? 0) !== policy.revision ||
        (!previous && remove)
      )
        return yield* new StateConflictError({
          message: "The policy changed. Refresh and try again.",
        })
      if (user.twoFactorEnabled)
        yield* requireTwoFactorCodeEffect(user, proof, headers)
      else yield* requireAccountPasswordEffect(user, proof)
      if (remove) {
        yield* db.execute(
          "policies.remove",
          `DELETE FROM ${t("security_policy")} WHERE id=?`,
          [policy.id]
        )
        return
      }
      const saved = { ...policy, revision: policy.revision + 1 }
      yield* db.transaction("policies.save", (transaction) =>
        Effect.gen(function* () {
          yield* transaction.execute(
            `INSERT INTO ${t("security_policy")} (id,revision,target,subject,definition)
     VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE revision=VALUES(revision),target=VALUES(target),subject=VALUES(subject),definition=VALUES(definition)`,
            [
              saved.id,
              saved.revision,
              saved.target,
              saved.subject,
              JSON.stringify(saved),
            ]
          )
          // Shorten existing write links from issue time. Lifting the limit never revives a link.
          if (saved.cliHours !== null) {
            const excluded = saved.exclude.map((e) => e.subject)
            yield* transaction.execute(
              `UPDATE ${t("cli_credential")} SET expires_at=LEAST(COALESCE(expires_at,created_at+?),created_at+?) WHERE access_mode='full_access' AND revoked_at IS NULL ${saved.target === "user" ? "AND user_id=?" : ""} ${excluded.length ? `AND user_id NOT IN (${excluded.map(() => "?").join(",")})` : ""}`,
              [
                saved.cliHours * 3600000,
                saved.cliHours * 3600000,
                ...(saved.target === "user" ? [saved.subject] : []),
                ...excluded,
              ]
            )
          }
        })
      )
    }),
  publish: ({ exit }) => {
    if (exit._tag === "Success")
      publishRealtimeChange({
        type: "hearth.invalidate",
        audience: { kind: "authenticated" },
        topics: ["security-policies"],
      })
  },
  audit: ({ input }) => ({ kind: "policy", id: input.policy.id }),
})
