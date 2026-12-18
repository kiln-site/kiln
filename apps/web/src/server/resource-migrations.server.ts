import { getRequest } from "@tanstack/react-start/server"
import { instanceKind } from "@workspace/contracts"
import { matchingPolicies } from "@/effect/security-policies"
import { effectiveRules, strongest } from "@/lib/security-policies"
import { verifyAction } from "@/server/policy-verification.server"
// The migration server functions in ./resource-migrations authenticate the
// caller and hand the signed-in user to these handlers.
import { nounLabel, type ResourceLimits } from "@workspace/contracts"
import type { z } from "zod"

import { listResourceAddressesEffect } from "@/effect/addresses"
import {
  InvalidRequestError,
  PermissionDeniedError,
  ResourceNotFoundError,
  StateConflictError,
} from "@/effect/errors"
import { promiseEffect, recoverPromise } from "@/effect/promise"
import { operation, signedIn } from "@/operations/operation"
import { runAppEffect } from "@/effect/runtime"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { requireBackupStorageSelection } from "@/lib/backup-storage-selection.server"
import { requireDeleteConfirmation } from "@/lib/delete-confirmation.server"
import {
  activeRelay,
  listPersistedRelays,
  type PersistedRelay,
} from "@/lib/relay-registry"
import type {
  MigratedKindName,
  resourceMigrationServingInputSchema,
  resourceReferenceSchema,
  startResourceMigrationInputSchema,
} from "@/lib/resource-migration-input"
import {
  migrationHandOvers,
  migrationScope,
  type MigratedDescription,
  type MigratedKind,
  type MigrationHandOver,
  type MigrationHandOverCounts,
  type MigrationWarnings,
} from "@/lib/resource-migration-kinds/kind.server"
import {
  destinationPermissions,
  migratedKind,
  requireMigrationPermissions,
} from "@/lib/resource-migration-kinds/registry.server"
import type {
  MigrationRelayRoom,
  MigrationSourceRoom,
} from "@/lib/resource-migration-room"
import {
  checkMigrationRoom,
  loadRelayRoom,
  measureRoots,
  migrationSourceRoom,
} from "@/lib/resource-migration-room.server"
import {
  cancelResourceMigration,
  listResourceMigrationsEffect,
  startResourceMigrationEffect,
} from "@/lib/resource-migrations.server"
import { resolveScopeAuthorization } from "@/lib/scope-authorization.server"
import { schedulesToMove } from "@/server/schedule-moves.server"
import {
  relayWebServing,
  type RelayWebServing,
} from "@/server/relay-web-serving.server"
import {
  relayTransferProblemsEffect,
  type RelayTransferProblem,
} from "@/server/relay-transfers.server"

/** A Relay the resource could be copied to, and what stands in the way. */
export interface ResourceMigrationDestination {
  readonly current: boolean
  readonly id: string
  readonly name: string
  readonly nodeArch: string | null
  readonly problems: ReadonlyArray<
    | RelayTransferProblem
    | { code: "destination"; relayId: string; message: string; remedy: string }
  >
  /** What it can give the copy; null when it couldn't say. */
  readonly room: MigrationRelayRoom | null
  /** The schedules a move there leaves on the old one, as `schedules`. */
  readonly schedulesStaying: ReadonlyArray<string | null>
  /** Names of its kind there already, which a copy can't take. */
  readonly takenNames: ReadonlyArray<string>
}

/** What the Move or duplicate dialog offers for one resource. */
export interface ResourceMigrationPreview extends MigrationHandOverCounts {
  readonly allowed: {
    readonly backup: boolean
    readonly copyAccess: boolean
    /** Deleting it after a move, which backs it up first. */
    readonly delete: boolean
    readonly linkBackups: boolean
    readonly network: boolean
    /** Stopping and starting it, as a duplicate that stops it does. */
    readonly power: boolean
    /** Stopping it, as a move does. */
    readonly stop: boolean
  }
  readonly destinations: ReadonlyArray<ResourceMigrationDestination>
  readonly kind: MigratedKindName
  /** What its kind is called, inside a sentence. */
  readonly noun: string
  /** What its kind has, of what the dialog can offer. */
  readonly offers: {
    /** Whether a copy's activity can include the old one's history. */
    readonly activity: boolean
    readonly nameLimit: number
    /** Whether it has to run to be copied, so it's never stopped first. */
    readonly copiedRunning: boolean
    /** Whether a move can deploy its copy before handing anything over. */
    readonly deploy: boolean
    readonly handOvers: ReadonlyArray<MigrationHandOver>
    /** Whether its copy can be given limits of its own. */
    readonly limits: boolean
    /** Whether it is stopped and started at all. */
    readonly power: boolean
  }
  /**
   * What it takes and its Relay has room for, to check a copy fits; null
   * when its Relay couldn't say.
   */
  readonly room: {
    readonly resource: MigrationSourceRoom
    readonly source: MigrationRelayRoom
  } | null
  /** Its hostnames whose DNS Kiln doesn't keep. */
  readonly manualDns: ReadonlyArray<string>
  /**
   * Whether a copy starts empty, its data left on it alone: a database
   * whose engine Kiln can't dump.
   */
  readonly emptyCopy: boolean
  /**
   * The schedules a move takes to the copy, or would: each by its name, or
   * null for one the person can't see.
   */
  readonly schedules: ReadonlyArray<string | null>
  /** What to know before each way of copying it. */
  readonly warnings: MigrationWarnings
  readonly source: {
    /** Whether a move deploys its copy unless it's asked not to. */
    readonly deploys: boolean
    readonly id: string
    /** The limits its copy takes unless it's given others. */
    readonly limits: ResourceLimits | null
    readonly name: string
    readonly nodeArch: string | null
    readonly provisioning: boolean
    readonly relayId: string
    readonly relayName: string
    readonly running: boolean
  }
}

export async function previewResourceMigrationHandler(
  user: AuthenticatedUser,
  data: z.infer<typeof resourceReferenceSchema>
): Promise<ResourceMigrationPreview> {
  const { authorization, description, kind, relay } = await authorizeSource(
    user,
    data
  )
  if (description.unbuildable)
    throw new StateConflictError({ message: description.unbuildable })
  const relays = (await listPersistedRelays()).filter((item) => item.enabled)
  // Asked once: the same for every Relay it could go to.
  const creates = destinationPermissions(kind, {
    id: data.id,
    relayId: relay.id,
  })
  const roots = await runAppEffect(
    "resourceMigrations.preview.roots",
    kind.sourceRoots(relay.id, data.id)
  )
  const [sourceRoom, measured] = await Promise.all([
    recoverPromise(
      () => loadRelayRoom(relay, { subject: user.id }),
      () => null
    ),
    recoverPromise(
      () => measureRoots(relay, roots, user.id),
      () => null
    ),
  ])
  const reference = { id: data.id, kind: kind.kind, relayId: relay.id }
  const schedules = await schedulesOf(user, kind, reference)
  const destinations = await Promise.all(
    relays.map(async (candidate) => {
      const there = await resolveScopeAuthorization({
        scope: {
          relayId: candidate.id,
          resourceId: candidate.id,
          resourceType: "relay",
        },
        user,
      })
      if (!(await creates).every(there.allows)) return null
      const [problems, takenNames, space, staying] = await Promise.all([
        transferProblems(relay, candidate, roots, description),
        kind.takenNames(candidate, user.id),
        candidate.id === relay.id
          ? sourceRoom
          : recoverPromise(
              () => loadRelayRoom(candidate, { subject: user.id }),
              () => null
            ),
        candidate.id === relay.id ? [] : schedules.staying(candidate.id),
      ])
      return {
        current: candidate.id === relay.id,
        id: candidate.id,
        name: candidate.name,
        nodeArch: candidate.nodeArch,
        problems,
        room: space?.room ?? null,
        schedulesStaying: staying,
        takenNames,
      } satisfies ResourceMigrationDestination
    })
  )
  const { network } = kind.permissions
  const allowed = {
    backup: authorization.allows("backup.create"),
    copyAccess: authorization.allows("access.read"),
    delete:
      authorization.allows(kind.permissions.delete) &&
      (kind.finalBackup === false || authorization.allows("backup.create")),
    linkBackups: authorization.allows("backup.download"),
    network: network !== undefined && authorization.allows(network),
    power:
      authorization.allows("instance.power.stop") &&
      authorization.allows("instance.power.start"),
    stop: authorization.allows("instance.power.stop"),
  }
  const [counts, manualDns] = await Promise.all([
    kind.handOverCounts(relay, data.id, user, {
      backups: authorization.allows("backup.read"),
      network: allowed.network,
    }),
    allowed.network ? manualHostnames(reference) : [],
  ])
  return {
    ...counts,
    emptyCopy: kind.kind === "database" && roots.length === 0,
    manualDns,
    schedules: schedules.names,
    allowed,
    destinations: destinations.filter((item) => item !== null),
    kind: kind.kind,
    noun: kind.noun,
    offers: {
      // History is read from a game server's own records so far.
      activity: kind.kind === "instance",
      copiedRunning: kind.copiedRunning,
      deploy: Boolean(kind.deploy),
      nameLimit: kind.nameLimit,
      handOvers: migrationHandOvers.filter((name) => kind.handOver[name]),
      limits: description.limits !== null,
      power: kind.powered,
    },
    room: sourceRoom
      ? {
          resource: migrationSourceRoom(description, measured),
          source: sourceRoom.room,
        }
      : null,
    warnings: (await kind.warnings?.(relay, data.id, user.id)) ?? {
      duplicate: [],
      migrate: [],
    },
    source: {
      deploys: description.deploys ?? false,
      id: data.id,
      limits: description.limits,
      name: description.name,
      nodeArch: relay.nodeArch,
      provisioning: description.provisioning,
      relayId: relay.id,
      relayName: relay.name,
      running: description.running,
    },
  }
}

export async function startResourceMigrationHandler(
  user: AuthenticatedUser,
  data: z.infer<typeof startResourceMigrationInputSchema>,
  credentialId?: string | null
): Promise<{ id: string }> {
  const { description, kind, relay } = await authorizeSource(user, data)
  if (description.provisioning) {
    throw new StateConflictError({
      message: `Wait for this ${kind.noun} to finish being created first`,
    })
  }
  if (description.unbuildable) {
    throw new StateConflictError({ message: description.unbuildable })
  }
  const destination = await activeRelay(data.destinationRelayId)
  if (data.mode === "migrate" && destination.id === relay.id) {
    throw new InvalidRequestError({
      message: `Choose another Relay to move this ${kind.noun} to`,
    })
  }
  // A move always stops what can be stopped: the copy must be the last of
  // it. Only what its kind has is handed over.
  const moved = data.mode === "migrate"
  const options = {
    ...data.options,
    backup: kind.backupFirst ? data.options.backup : null,
    copyAccess: Boolean(kind.handOver.access) && data.options.copyAccess,
    deleteSource: moved ? data.options.deleteSource : null,
    deployCopy: moved && Boolean(kind.deploy) && data.options.deployCopy,
    limits: description.limits ? data.options.limits : null,
    linkBackups: Boolean(kind.handOver.backups) && data.options.linkBackups,
    moveDomain:
      moved && Boolean(kind.handOver.domains) && data.options.moveDomain,
    moveWebRoutes:
      moved && Boolean(kind.handOver.routes) && data.options.moveWebRoutes,
    stopSource:
      kind.powered &&
      (moved || (!kind.copiedRunning && data.options.stopSource)),
  }
  // Each option needs its own permission, checked again as the copy goes.
  await requireMigrationPermissions(user, {
    destination: { relayId: destination.id },
    kind: kind.kind,
    mode: data.mode,
    options,
    source: { id: data.id, relayId: relay.id },
  })
  if (kind.kind !== "volume" && (moved || options.copyAccess)) {
    const rules = effectiveRules(
      await runAppEffect(
        "policy.migration",
        matchingPolicies(user.id, [
          { resourceType: kind.kind, resourceId: data.id, relayId: relay.id },
        ])
      )
    )
    await verifyAction(
      user,
      strongest([
        moved ? rules.move : null,
        options.copyAccess ? rules.access : null,
      ]),
      !!credentialId
    )
  }
  // Read now, before anything is made or stopped: a move that couldn't hand
  // them over would stop the old one first and fail at its end.
  if (options.moveWebRoutes) {
    const { webRoutes } = await kind.handOverCounts(relay, data.id, user, {
      backups: false,
      network: true,
    })
    if (webRoutes === null) {
      throw new StateConflictError({
        message: `${relay.name} couldn't say which domains ${description.name} has`,
      })
    }
  }
  // A backup first goes where they chose: the copy holds that while it runs.
  const backupStorageIds = options.backup ? [options.backup.storageId] : []
  if (kind.kind !== "app") {
    await requireBackupStorageSelection({
      relayId: relay.id,
      storageIds: backupStorageIds,
      targetId: data.id,
      targetKind: kind.kind,
      user,
    })
  }
  // Deleting the old one backs it up first, to a destination they may use.
  if (options.deleteSource) {
    await requireDeleteConfirmation({
      ...(kind.kind === "volume"
        ? {}
        : {
            instance: {
              kind: instanceKind(kind.kind),
              id: data.id,
              relayId: relay.id,
            },
            finalBackup: kind.kind !== "app" && kind.finalBackup !== false,
            ...(credentialId ? {} : { headers: getRequest().headers }),
          }),
      confirmation: data.confirmation?.confirmation ?? "",
      name: description.name,
      password: data.confirmation?.password ?? "",
      user,
    })
    if (kind.kind !== "app" && kind.finalBackup !== false) {
      await requireBackupStorageSelection({
        relayId: relay.id,
        storageIds: [options.deleteSource.storageId],
        targetId: data.id,
        targetKind: kind.kind,
        user,
      })
    }
  }
  const roots = await runAppEffect(
    "resourceMigrations.start.roots",
    kind.sourceRoots(relay.id, data.id)
  )
  const problems = await transferProblems(
    relay,
    destination,
    roots,
    description
  )
  if (problems.length) {
    throw new StateConflictError({
      message: problems
        .map((problem) =>
          problem.code === "destination"
            ? problem.message + ". " + problem.remedy
            : problem.message
        )
        .join(". "),
    })
  }
  if ((await kind.takenNames(destination, user.id)).includes(data.name)) {
    throw new StateConflictError({
      message: `${destination.name} already has ${aNoun(kind.noun)} named ${data.name}`,
    })
  }
  const room = await checkMigrationRoom({
    backup: options.backup,
    copyLimits: options.limits,
    destination,
    kind: kind.kind,
    limits: true,
    source: relay,
    sourceId: data.id,
    subject: user.id,
  })
  if (room.length) {
    throw new StateConflictError({
      message: room.map((problem) => problem.message).join(". "),
    })
  }
  const id = await runAppEffect(
    "resourceMigrations.start",
    startResourceMigrationEffect({
      actor: user,
      ...(credentialId ? { credentialId } : {}),
      backupStorageIds,
      destinationName: data.name,
      destinationRelayId: destination.id,
      kind: kind.kind,
      mode: data.mode,
      options,
      source: { id: data.id, name: description.name, relayId: relay.id },
    })
  )
  return { id }
}

/**
 * Moves a resource to another Relay as the Move dialog does when nothing in
 * it is changed: under its own name unless given another, with everything
 * it can carry that the person may carry, deployed there if it runs here.
 * Refuses what the dialog wouldn't start. Answers the move's ID, whether
 * its copy starts empty, and what the dialog would have said to know first.
 */
type MoveInput = z.infer<typeof resourceReferenceSchema> & {
  readonly destinationRelayId: string
  readonly writersStopped: boolean
  readonly allowEmpty: boolean
  readonly name?: string | undefined
}

// Record who requested the move separately from the durable workflow,
// which acquires the resource lanes and rechecks permissions on admission.
export const requestMove = operation<MoveInput>()({
  name: "resource.migration.request",
  doing: "Requesting a move",
  authorize: ({ user }) => signedIn(user),
  locks: () => [],
  run: ({ actor, context: person, input }) =>
    promiseEffect(() =>
      startResourceMoveHandler(person, input, actor.credentialId)
    ),
  audit: ({ input }) => ({
    id: input.id,
    kind: input.kind,
    relayId: input.relayId,
  }),
})

async function startResourceMoveHandler(
  user: AuthenticatedUser,
  data: MoveInput,
  credentialId: string | null
): Promise<{ id: string; emptyCopy: boolean; notes: Array<string> }> {
  if (data.kind === "database" && !data.writersStopped) {
    throw new InvalidRequestError({
      message:
        "Stop all database writers through cutover, then confirm with --writers-stopped. Kiln cannot freeze writes during a move",
    })
  }
  const reference = { id: data.id, kind: data.kind, relayId: data.relayId }
  const preview = await previewResourceMigrationHandler(user, reference)
  const { allowed, noun, offers, source } = preview
  const destination = preview.destinations.find(
    (candidate) => candidate.id === data.destinationRelayId
  )
  if (!destination) {
    // Not found, paused, or not one they may create on. One answer for all
    // three, so the endpoint can't be used to learn which Relays exist.
    throw new ResourceNotFoundError({
      message: `Relay ${data.destinationRelayId} isn't one you can move ${aNoun(noun)} to. Run \`kiln relays list\` to see the Relays you can use`,
      resource: "relay",
    })
  }
  if (destination.current) {
    throw new InvalidRequestError({
      message: `${source.name} is already on ${destination.name}. Choose another Relay to move it to`,
    })
  }
  if (offers.power && !allowed.stop) {
    throw new PermissionDeniedError({
      message: `Moving ${source.name} stops it, which you may not do`,
    })
  }
  if (preview.emptyCopy && !data.allowEmpty) {
    throw new InvalidRequestError({
      message:
        "This engine cannot be dumped. Only the old database will have data. Pass --allow-empty to accept an empty destination",
    })
  }
  const handsOverNames =
    offers.handOvers.includes("routes") || offers.handOvers.includes("domains")
  // Not the same as having none: a move now would leave them behind.
  if (handsOverNames && allowed.network && preview.webRoutes === null) {
    throw new StateConflictError({
      message: `${source.relayName} couldn't say which domains ${source.name} has. Try again`,
    })
  }
  const name = data.name?.trim() ?? source.name.slice(0, offers.nameLimit)
  if (!name) throw new InvalidRequestError({ message: "Give the copy a name" })
  if (name.length > offers.nameLimit) {
    throw new InvalidRequestError({
      message: `${nounLabel(noun)} names are at most ${offers.nameLimit} characters`,
    })
  }
  const gameNames = preview.domains.managed ? preview.domains.names : []
  const webNames = preview.webRoutes ?? []
  const moveNames =
    handsOverNames && allowed.network && gameNames.length + webNames.length > 0
  const copyAccess =
    offers.handOvers.includes("access") &&
    preview.access > 0 &&
    allowed.copyAccess
  const linkBackups =
    offers.handOvers.includes("backups") &&
    allowed.linkBackups &&
    preview.backups.anywhere > 0
  const deployCopy = offers.deploy && source.deploys
  const { id } = await startResourceMigrationHandler(
    user,
    {
      ...reference,
      destinationRelayId: destination.id,
      mode: "migrate",
      name,
      options: {
        backup: null,
        copyAccess,
        deleteSource: null,
        deployCopy,
        keepActivity: offers.activity,
        limits: null,
        linkBackups,
        moveDomain: moveNames && gameNames.length > 0,
        moveWebRoutes: moveNames && webNames.length > 0,
        stopSource: true,
      },
    },
    credentialId
  )
  // What the dialog says to know first, and what it can't carry.
  const manual = new Set(preview.manualDns)
  const staying = destination.schedulesStaying
  const notes = [
    // Said whether or not it has any: without that permission, its web
    // routes can't be read to tell.
    ...(handsOverNames && !allowed.network
      ? [
          "Any domains it has stay with the old one: moving them needs permission to change its network.",
        ]
      : []),
    ...(moveNames
      ? webNames
          .filter((name) => manual.has(name))
          .map(
            (name) =>
              `Point ${name} at ${destination.name} yourself: Kiln doesn't keep its DNS.`
          )
      : []),
    ...(offers.handOvers.includes("access") &&
    preview.access > 0 &&
    !allowed.copyAccess
      ? ["Who has access to it isn't copied: you can't see who has access."]
      : []),
    ...(offers.deploy && !deployCopy
      ? [
          "The copy isn't deployed: deploy it once you've checked its settings. Domains that move with it don't answer until then.",
        ]
      : []),
    ...(staying.length > 0
      ? [
          staying.length === 1
            ? "A schedule still runs on the old one, since you can't edit it for the copy."
            : `${staying.length} schedules still run on the old one, since you can't edit them for the copy.`,
        ]
      : []),
    ...(destination.nodeArch &&
    source.nodeArch &&
    destination.nodeArch !== source.nodeArch
      ? [
          `${destination.name} runs ${destination.nodeArch}; its image must support it.`,
        ]
      : []),
    ...preview.warnings.migrate.map((note) =>
      typeof note === "string" ? note : note.text
    ),
  ]
  return { id, emptyCopy: preview.emptyCopy, notes }
}

// "a game server", "an App".
function aNoun(noun: string) {
  return `${/^[aeiou]/iu.test(noun) ? "an" : "a"} ${noun}`
}

/** Whether domains moved with it to a Relay would work there. */
export async function resourceMigrationServingHandler(
  user: AuthenticatedUser,
  data: z.infer<typeof resourceMigrationServingInputSchema>
): Promise<RelayWebServing> {
  const { kind, relay } = await authorizeSource(user, data)
  const destination = await activeRelay(data.destinationRelayId)
  const there = await resolveScopeAuthorization({
    scope: {
      relayId: destination.id,
      resourceId: destination.id,
      resourceType: "relay",
    },
    user,
  })
  for (const permission of await destinationPermissions(kind, {
    id: data.id,
    relayId: relay.id,
  })) {
    there.require(permission)
  }
  return relayWebServing(destination, relay)
}

// Its hostnames whose DNS someone keeps themselves, or that Cloudflare had
// before Kiln: each is theirs to point at the new Relay.
async function manualHostnames(reference: {
  readonly id: string
  readonly kind: MigratedKindName
  readonly relayId: string
}): Promise<Array<string>> {
  if (reference.kind !== "app" && reference.kind !== "instance") return []
  const rows = await runAppEffect(
    "resourceMigrations.preview.addresses",
    listResourceAddressesEffect({
      relayId: reference.relayId,
      resourceId: reference.id,
      resourceType: reference.kind,
    })
  )
  return rows
    .filter((row) => row.connectionId === null || row.status === "external")
    .map((row) => row.hostname)
}

// A volume's stay with it: nothing that uses it moves to its copy.
async function schedulesOf(
  user: AuthenticatedUser,
  kind: MigratedKind,
  reference: { readonly id: string; readonly relayId: string }
): ReturnType<typeof schedulesToMove> {
  return kind.kind === "volume" || !kind.handOver.schedules
    ? { names: [], staying: async () => [] }
    : schedulesToMove(user, { ...reference, kind: kind.kind })
}

export function listResourceMigrationsHandler(user: AuthenticatedUser) {
  return runAppEffect(
    "resourceMigrations.list",
    listResourceMigrationsEffect(user.id)
  )
}

export async function cancelResourceMigrationHandler(
  user: AuthenticatedUser,
  id: string
) {
  await cancelResourceMigration(user, id)
}

// Copying a resource needs what its kind says copying one takes, and for it
// to be on its Relay.
async function authorizeSource(
  user: AuthenticatedUser,
  data: z.infer<typeof resourceReferenceSchema>
): Promise<{
  authorization: Awaited<ReturnType<typeof resolveScopeAuthorization>>
  description: MigratedDescription
  kind: MigratedKind
  relay: PersistedRelay
}> {
  const kind = migratedKind(data.kind)
  const relay = await activeRelay(data.relayId)
  const authorization = await resolveScopeAuthorization({
    scope: migrationScope(kind.kind, { id: data.id, relayId: relay.id }),
    user,
  })
  for (const permission of kind.permissions.copy) {
    authorization.require(permission)
  }
  const description = await kind.describe(relay, data.id, user.id)
  if (!description) {
    throw new ResourceNotFoundError({
      message: `This ${kind.noun} isn't on this Relay`,
      resource: kind.kind,
    })
  }
  return { authorization, description, kind, relay }
}

// What would keep any of its roots from being copied between two Relays,
// each problem once.
async function transferProblems(
  source: PersistedRelay,
  destination: PersistedRelay,
  roots: ReadonlyArray<string>,
  description: MigratedDescription
): Promise<ResourceMigrationDestination["problems"]> {
  const problem = description.targetProblem?.(destination.id)
  const found = await Promise.all(
    roots.map((rootId) =>
      runAppEffect(
        "resourceMigrations.transferProblems",
        relayTransferProblemsEffect({
          destination,
          destinationRootId: rootId,
          source,
          sourceRootId: rootId,
        })
      )
    )
  )
  const seen = new Set<string>()
  const transfers = found.flat().filter((problem) => {
    const key = `${problem.code}:${problem.relayId}:${problem.message}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  return problem
    ? [
        { code: "destination", relayId: destination.id, ...problem },
        ...transfers,
      ]
    : transfers
}
