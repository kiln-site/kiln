import { scopeType } from "@workspace/contracts"
import { Effect } from "effect"
import { Database } from "@/effect/database"
import { promiseEffect } from "@/effect/promise"
import { databaseTable } from "@/lib/database-config"
import { exclusive, partKey, relayKey, resourceKey } from "@/operations/lanes"
import {
  operation,
  signedIn,
  runOperationPromise,
} from "@/operations/operation"
import { runAppEffect } from "@/effect/runtime"
import type { AuthenticatedUser } from "@/lib/auth-session"
import {
  applyChanges,
  differences,
  type Section,
} from "@/lib/configuration-history"
import {
  listRevisions,
  revisionAt,
  servicesFromFields,
  staleConfiguration,
  type HistoryTarget,
} from "@/lib/configuration-revisions.server"
import { resolveScopeAuthorization } from "@/lib/scope-authorization.server"
import { locateReadableInstance } from "./instance-reads.server"
import { instanceRename, instanceLimits } from "./instance-verbs.server"
import {
  renameRelayOperation,
  renameRelaySchema,
} from "./relay-operations.server"

export type HistoryRequest = HistoryTarget & { section: Section }

export async function historyAccess(
  user: AuthenticatedUser,
  target: HistoryRequest
) {
  const { id, relayId, kind, section } = target
  if (kind === "relay") {
    if (id !== relayId || section !== "name") throw staleConfiguration()
  } else {
    const actual = await runAppEffect(
      "history.locate",
      locateReadableInstance(user, id)
    )
    if (actual.kind !== kind || actual.relayId !== relayId)
      throw staleConfiguration()
  }
  const authorization = await resolveScopeAuthorization({
    user,
    scope: { relayId, resourceId: id, resourceType: scopeType(kind) },
  })
  if (kind === "relay" && !authorization.allows("relay.audit.read"))
    authorization.require("relay.configure")
  return authorization.allows(
    section === "limits"
      ? "instance.limits.write"
      : kind === "relay"
        ? "relay.configure"
        : kind === "server"
          ? "instance.configuration.write"
          : kind === "database"
            ? "database.delete"
            : "app.manage"
  )
}

export async function readHistory(
  user: AuthenticatedUser,
  target: HistoryRequest,
  before?: number
) {
  const writable = await historyAccess(user, target)
  return {
    writable,
    ...(await runAppEffect(
      "history.list",
      listRevisions(target, target.section, before)
    )),
  }
}

export const compareVersions = Effect.fn("Configuration.compare")(function* (
  target: HistoryRequest,
  version: number,
  against?: number
) {
  const selected = yield* revisionAt(target, target.section, version)
  const current = yield* revisionAt(target, target.section, against)
  return {
    head: current.head,
    against: current.version,
    changes: differences(current.fields, selected.fields),
  }
})

// The browser names a version and fields, never the values to write.
// Derive the patch here. The normal write rechecks permissions and the
// actual state under its own lane, including changes outside this history.
export async function restoreFields(
  user: AuthenticatedUser,
  target: HistoryRequest,
  version: number,
  head: number,
  paths: string[]
) {
  if (!(await historyAccess(user, target)))
    throw new Error("You cannot restore these settings")
  const current = await runAppEffect(
    "history.current",
    revisionAt(target, target.section)
  )
  if (current.head !== head) throw staleConfiguration()
  const selected = await runAppEffect(
    "history.selected",
    revisionAt(target, target.section, version)
  )
  const changes = differences(current.fields, selected.fields).filter((c) =>
    paths.includes(c.path)
  )
  if (!changes.length || changes.length !== paths.length)
    throw staleConfiguration()
  const next = applyChanges(current.fields, changes)
  const restore = { version, head, expected: current.fields }
  const { kind, id, relayId } = target
  if (target.section === "name") {
    if (typeof next.name !== "string") throw staleConfiguration()
    if (kind === "relay") {
      await runOperationPromise(
        renameRelayOperation,
        { ...renameRelaySchema.parse({ relayId, name: next.name }), restore },
        { user }
      )
    } else {
      await runOperationPromise(
        instanceRename,
        { id, kind, relayId, name: next.name, restore },
        { user }
      )
    }
  } else {
    await runOperationPromise(
      instanceLimits,
      {
        id,
        kind,
        relayId,
        restore,
        ...(kind === "app"
          ? { serviceLimits: servicesFromFields(next) }
          : {
              limits: Object.fromEntries(changes.map((c) => [c.path, c.after])),
            }),
      },
      { user }
    )
  }
}

// A checkpoint names an immutable version. Naming it never re-applies
// settings, and a second person cannot replace an existing name.
export const checkpointVersion = operation<
  HistoryRequest & { version: number; name: string }
>()({
  name: "configuration.checkpoint",
  doing: "Naming a configuration checkpoint",
  authorize: ({ input, user }) =>
    signedIn(user).pipe(
      Effect.flatMap((person) =>
        promiseEffect(async () => {
          if (!(await historyAccess(person, input)))
            throw new Error("You cannot name this checkpoint")
        })
      )
    ),
  locks: ({ input: { kind, id, relayId, section } }) => [
    exclusive(
      partKey(
        kind === "relay"
          ? relayKey(id)
          : resourceKey(scopeType(kind), relayId, id),
        "history-" + section
      )
    ),
  ],
  run: ({ input }) =>
    Effect.gen(function* () {
      const db = yield* Database
      const { id, relayId, kind, section, version, name } = input
      const result = yield* db.execute(
        "configuration.checkpoint",
        `UPDATE ${databaseTable("configuration_revision")}
     SET checkpoint_name=? WHERE target_id=? AND target_kind=? AND relay_id=? AND section=? AND version=? AND confirmed=1 AND checkpoint_name IS NULL`,
        [name, id, kind, relayId, section, version]
      )
      if (!result.affectedRows) return yield* staleConfiguration()
    }),
  audit: ({ input }) => ({
    kind: scopeType(input.kind),
    id: input.id,
    relayId: input.relayId,
  }),
})
