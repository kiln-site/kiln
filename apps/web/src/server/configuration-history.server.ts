import { scopeType } from "@workspace/contracts"
import { Effect } from "effect"
import { runOperationPromise } from "@/operations/operation"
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
  return authorization
}

function restorePermission({ section, kind }: HistoryRequest) {
  return section === "limits"
    ? "instance.limits.write"
    : kind === "relay"
      ? "relay.configure"
      : kind === "server"
        ? "instance.configuration.write"
        : kind === "database"
          ? "database.delete"
          : "app.manage"
}

export async function readHistory(
  user: AuthenticatedUser,
  target: HistoryRequest,
  before?: number
) {
  const authorization = await historyAccess(user, target)
  // A game server's read grant includes Activity. Other kinds require
  // audit access on the Relay to see who made a change and how.
  const showActor =
    target.kind === "server" || authorization.allows("relay.audit.read")
  return {
    writable: authorization.allows(restorePermission(target)),
    ...(await runAppEffect(
      "history.list",
      listRevisions(target, target.section, showActor, before)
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
  const authorization = await historyAccess(user, target)
  authorization.require(restorePermission(target))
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
