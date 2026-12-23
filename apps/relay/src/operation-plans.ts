/**
 * Which lane locks each kind of Relay work takes. Every actor that changes a
 * resource uses these, so Hearth requests, browser and SFTP writes,
 * schedules, crash recovery, and background workers wait for each other.
 */
import {
  appIdFromFileRoot,
  appVolumeFromFileRoot,
  appTailscaleMember,
  databaseIdFromFileRoot,
  databaseTailscaleMember,
  instanceTailscaleMember,
  isRelayFileRoot,
  volumeIdFromTransferRoot,
  type BackupTaskInput,
  type RelayControlOperation,
  type HostedScopeType,
  type ResourceType,
} from "@workspace/contracts"
import { Predicate } from "effect"

import { composeVolumeId } from "./volumes.js"
import {
  exclusive,
  laneKeys,
  shared,
  type LaneLock,
} from "./operation-lanes.js"

/** Changing a game server's running process: power and console input. */
export function instanceLifecycleLocks(instanceId: string): Array<LaneLock> {
  return [
    shared(laneKeys.instance(instanceId)),
    exclusive(laneKeys.instanceLifecycle(instanceId)),
  ]
}

/**
 * Starting a game server also recreates its container with its current
 * routes and ports, so it waits for route and proxy changes.
 */
export function instanceStartLocks(instanceId: string): Array<LaneLock> {
  return [...instanceLifecycleLocks(instanceId), shared(laneKeys.routes)]
}

export function instancePowerLocks(
  instanceId: string,
  action: string
): Array<LaneLock> {
  return action === "start" || action === "restart"
    ? instanceStartLocks(instanceId)
    : instanceLifecycleLocks(instanceId)
}

/** Writing a game server's files. Live backups run alongside. */
export function instanceFileLocks(instanceId: string): Array<LaneLock> {
  return [
    shared(laneKeys.instance(instanceId)),
    exclusive(laneKeys.instanceFiles(instanceId)),
  ]
}

/** Reading a game server whole, as a backup does, while it keeps running. */
export function instanceReadLocks(instanceId: string): Array<LaneLock> {
  return [shared(laneKeys.instance(instanceId))]
}

/** Replacing a game server: delete, redeploy, restore, or recreation. */
export function instanceReplaceLocks(instanceId: string): Array<LaneLock> {
  return [exclusive(laneKeys.instance(instanceId))]
}

export function appLifecycleLocks(appId: string): Array<LaneLock> {
  return [shared(laneKeys.app(appId)), exclusive(laneKeys.appLifecycle(appId))]
}

export function appFileLocks(appId: string): Array<LaneLock> {
  return [shared(laneKeys.app(appId)), exclusive(laneKeys.appFiles(appId))]
}

/** Reading an App while it keeps running, as opening a shell in it does. */
export function appReadLocks(appId: string): Array<LaneLock> {
  return [shared(laneKeys.app(appId))]
}

export function appReplaceLocks(appId: string): Array<LaneLock> {
  return [exclusive(laneKeys.app(appId))]
}

/** Creating an App connected to databases, which may still be provisioning. */
export function appCreateLocks(
  appId: string,
  databaseIds: ReadonlyArray<string>
): Array<LaneLock> {
  return [
    ...appReplaceLocks(appId),
    ...databaseIds.map((id) => shared(laneKeys.databaseConnections(id))),
  ]
}

/**
 * Starting an App, which also reads every volume it mounts: a restore of one
 * holds it alone, so the App waits for it rather than start on half its
 * files, even an App that began using the volume after the restore checked
 * which Apps did.
 */
export function appStartLocks(
  appId: string,
  volumeIds: ReadonlyArray<string>
): Array<LaneLock> {
  return [...appLifecycleLocks(appId), ...volumeReferenceLocks(volumeIds)]
}

/** Changing a database itself: its settings, data, or container. */
export function databaseLocks(databaseId: string): Array<LaneLock> {
  return [exclusive(laneKeys.database(databaseId))]
}

/** Deleting a database forgets its connections, so none is added meanwhile. */
export function databaseDeleteLocks(databaseId: string): Array<LaneLock> {
  return [
    ...databaseLocks(databaseId),
    exclusive(laneKeys.databaseConnections(databaseId)),
  ]
}

/** Changing a database's running process: power and commands. */
export function databaseLifecycleLocks(databaseId: string): Array<LaneLock> {
  return [
    shared(laneKeys.database(databaseId)),
    exclusive(laneKeys.databaseLifecycle(databaseId)),
  ]
}

/**
 * Reading a database whole, as a dump or backup does. Its engine must keep
 * running, so power changes and commands wait for it.
 */
export function databaseReadLocks(databaseId: string): Array<LaneLock> {
  return [
    shared(laneKeys.database(databaseId)),
    shared(laneKeys.databaseLifecycle(databaseId)),
  ]
}

/** The kinds of resource whose power the Relay changes. */
export type PowerResourceKind = HostedScopeType

/**
 * A power action on any kind: the resource shared and its lifecycle
 * exclusive, and the routes too when a game server starts.
 */
export function resourcePowerLocks(
  kind: PowerResourceKind,
  id: string,
  action: string
): Array<LaneLock> {
  if (kind === "instance") return instancePowerLocks(id, action)
  if (kind === "app") return appLifecycleLocks(id)
  // A tunnel changes as a whole, as applying or removing it does.
  if (kind === "tunnel") return instanceReplaceLocks(id)
  return databaseLifecycleLocks(id)
}

/**
 * A one-off command in an App's service or a database's container. It
 * changes the running process as console input does, so it waits for power
 * changes and deployments and they wait for it.
 */
export function containerCommandLocks(
  kind: "app" | "database",
  id: string
): Array<LaneLock> {
  return kind === "app" ? appLifecycleLocks(id) : databaseLifecycleLocks(id)
}

/** The lane key a resource is replaced under, for its power intent. */
export function resourceLaneKey(kind: PowerResourceKind, id: string): string {
  if (kind === "instance" || kind === "tunnel") return laneKeys.instance(id)
  if (kind === "app") return laneKeys.app(id)
  return laneKeys.database(id)
}

/**
 * A volume opened through an App: several Apps can share one, so its writers
 * wait for each other, and it can't be deleted or restored meanwhile.
 */
function appVolumeFileLocks(appId: string, volumeId: string): Array<LaneLock> {
  return [
    ...appFileLocks(appId),
    shared(laneKeys.volume(volumeId)),
    exclusive(laneKeys.volumeFiles(volumeId)),
  ]
}

/** Writes under a file root, which is a game server, an App, or the host. */
export function fileRootWriteLocks(
  rootId: string,
  resolveInstance: InstanceResolver
): ReadonlyArray<LaneLock> | Promise<ReadonlyArray<LaneLock>> {
  if (isRelayFileRoot(rootId)) return [exclusive(laneKeys.hostFiles)]
  const volume = appVolumeFromFileRoot(rootId)
  if (volume) return appVolumeFileLocks(volume.appId, volume.volumeId)
  const appId = appIdFromFileRoot(rootId)
  if (appId) return appFileLocks(appId)
  return withInstance(resolveInstance(rootId), instanceFileLocks)
}

/**
 * A backup reads its target as it runs and a restore replaces it. Exports,
 * prunes, and deletes touch only stored artifacts.
 *
 * A volume backed up live is read beside other work. One
 * backed up stopped, as a final backup always is, also holds the lifecycle
 * of each App it stops, so nothing starts them meanwhile; a volume's are
 * the Apps that own or use it, and it holds the volume alone, so no App
 * that begins using it deploys or starts meanwhile. A restore replaces the App, or holds the
 * volume alone with every App that uses it, so none deploys or starts until
 * it's done.
 */
export function backupTaskLocks(
  input: BackupTaskInput,
  resolveInstance: InstanceResolver,
  resolveVolumeApps: VolumeAppsResolver
): ReadonlyArray<LaneLock> | Promise<ReadonlyArray<LaneLock>> {
  if (input.kind !== "create" && input.kind !== "restore") return []
  const { id, kind } = input.target
  const restore = input.kind === "restore"
  const stopped =
    input.kind === "create" &&
    (input.consistency === "stopped" || input.reason === "final_delete")
  if (kind === "volume") {
    const locks = (apps: ReadonlyArray<string>) => [
      // Stopped, nothing may mount it meanwhile, even an App that begins
      // using it, so the backup's label holds.
      restore || stopped
        ? exclusive(laneKeys.volume(id))
        : shared(laneKeys.volume(id)),
      ...(restore || stopped
        ? [...new Set(apps)].flatMap((appId) => appLifecycleLocks(appId))
        : []),
    ]
    if (!restore && !stopped) return locks([])
    return Promise.resolve(resolveVolumeApps(id)).then(locks)
  }
  if (kind === "instance") {
    return withInstance(
      resolveInstance(id),
      restore ? instanceReplaceLocks : instanceReadLocks
    )
  }
  if (kind === "database") {
    return restore ? databaseLocks(id) : databaseReadLocks(id)
  }
  // Kiln's own database is dumped beside writes to it, as they are beside
  // each other, but never while a pass restarts or repairs it.
  return [restore ? exclusive(laneKeys.platform) : shared(laneKeys.platform)]
}

/**
 * Streaming a file into a root, as a browser upload does. It runs alongside
 * other file work and waits only for work that replaces the whole root, such
 * as a restore or delete; putting the file in place then takes
 * `fileRootCommitLocks`. `rootId` is the full ID.
 */
export function fileRootTransferLocks(rootId: string): Array<LaneLock> {
  if (isRelayFileRoot(rootId)) return [shared(laneKeys.hostFiles)]
  // A database's dumps transfer beside reads of it, such as backups, and an
  // import, which reads the uploaded dump, waits for them.
  const databaseId = databaseIdFromFileRoot(rootId)
  if (databaseId) return databaseReadLocks(databaseId)
  const volume = appVolumeFromFileRoot(rootId)
  if (volume) {
    return [
      shared(laneKeys.app(volume.appId)),
      shared(laneKeys.volume(volume.volumeId)),
    ]
  }
  const appId = appIdFromFileRoot(rootId)
  return [shared(appId ? laneKeys.app(appId) : laneKeys.instance(rootId))]
}

/**
 * Putting a streamed upload in place, from inside its transfer. It waits for
 * the root's other writers, so a save that checks the file is unchanged
 * either sees the upload or is replaced by it, never loses it. A host upload
 * already waits for them, and nothing saves into a database's dumps.
 */
export function fileRootCommitLocks(rootId: string): Array<LaneLock> {
  if (isRelayFileRoot(rootId) || databaseIdFromFileRoot(rootId)) return []
  const volume = appVolumeFromFileRoot(rootId)
  if (volume) {
    return [
      exclusive(laneKeys.appFiles(volume.appId)),
      exclusive(laneKeys.volumeFiles(volume.volumeId)),
    ]
  }
  const appId = appIdFromFileRoot(rootId)
  return [
    exclusive(
      appId ? laneKeys.appFiles(appId) : laneKeys.instanceFiles(rootId)
    ),
  ]
}

/**
 * Packing a root for another Relay reads it whole beside other work, as a
 * backup does, and waits only for work that replaces it. `rootId` is the
 * full ID.
 */
export function transferPackLocks(rootId: string): Array<LaneLock> {
  // A volume is archived beside what uses it, as a live backup of it is.
  const volumeId = volumeIdFromTransferRoot(rootId)
  if (volumeId) return [shared(laneKeys.volume(volumeId))]
  return fileRootTransferLocks(rootId)
}

/**
 * Installing a transfer replaces what a root holds, so it runs alone: no
 * SFTP session or upload can change the folder under it.
 */
export function transferInstallLocks(rootId: string): Array<LaneLock> {
  if (isRelayFileRoot(rootId)) return [exclusive(laneKeys.hostFiles)]
  // A database's dump is run into it, as an import is.
  const databaseId = databaseIdFromFileRoot(rootId)
  if (databaseId) return databaseLocks(databaseId)
  // Nothing begins mounting a volume while it's filled: not the App it is
  // filled as, which is held whole, or any other.
  const appVolume = appVolumeFromFileRoot(rootId)
  const volumeId = appVolume?.volumeId ?? volumeIdFromTransferRoot(rootId)
  if (volumeId) {
    return [
      ...(appVolume ? appReplaceLocks(appVolume.appId) : []),
      exclusive(laneKeys.volume(volumeId)),
    ]
  }
  const appId = appIdFromFileRoot(rootId)
  if (appId) return appReplaceLocks(appId)
  return instanceReplaceLocks(rootId)
}

/**
 * A Tailscale stack's members as saved now, for planning a change to it.
 * The change checks, once it runs, that they're still what it planned for.
 */
export type TunnelReader = (stackId: string) => Promise<
  ReadonlyArray<{
    readonly enabled: boolean
    readonly memberId: string
    readonly httpsPort?: number
  }>
>

/** Whether a resource is frozen for its deletion. */
export type FrozenResourceCheck = (kind: ResourceType, id: string) => boolean

/**
 * The locks of a stack's members, from those saved and, for an apply, those
 * it asks for. One that joins or leaves the stack takes its lifecycle lock,
 * as its power changes do; one that stays as it is is only held, so it's
 * neither deleted nor replaced meanwhile, without waiting for its power
 * changes. One that stays as it is while it's frozen for its deletion isn't
 * held at all: the apply leaves it alone, and holding it would refuse every
 * change to the stack until it's gone.
 */
export function tailscaleMemberLocks(
  saved: ReadonlyArray<{
    readonly enabled: boolean
    readonly memberId: string
  }>,
  requested: ReadonlyArray<{
    readonly enabled: boolean
    readonly memberId: string
  }> | null,
  isFrozen: FrozenResourceCheck = () => false
): Array<LaneLock> {
  const active = (
    bindings: ReadonlyArray<{ enabled: boolean; memberId: string }>
  ) =>
    new Set(
      bindings.flatMap(({ enabled, memberId }) => (enabled ? [memberId] : []))
    )
  const before = active(saved)
  // Removing a stack takes every member off it.
  const after = requested ? active(requested) : new Set<string>()
  const named = new Set([
    ...saved.map(({ memberId }) => memberId),
    ...(requested ?? []).map(({ memberId }) => memberId),
  ])
  return [...named].flatMap((memberId) => {
    const changes = before.has(memberId) !== after.has(memberId)
    const app = appTailscaleMember(memberId)
    if (app) {
      if (changes) return appLifecycleLocks(app.appId)
      return isFrozen("app", app.appId) ? [] : [shared(laneKeys.app(app.appId))]
    }
    const databaseId = databaseTailscaleMember(memberId)
    if (databaseId) {
      if (changes) return databaseLocks(databaseId)
      return isFrozen("database", databaseId)
        ? []
        : [shared(laneKeys.database(databaseId))]
    }
    const instanceId = instanceTailscaleMember(memberId)
    if (instanceId) {
      if (changes) return instanceLifecycleLocks(instanceId)
      return isFrozen("instance", instanceId)
        ? []
        : [shared(laneKeys.instance(instanceId))]
    }
    return []
  })
}

function requestedTailscaleBindings(
  payload: Readonly<Record<string, unknown>>
): Array<{ enabled: boolean; memberId: string }> {
  const bindings = Array.isArray(payload.bindings) ? payload.bindings : []
  return bindings.flatMap((binding: unknown) => {
    if (!Predicate.isObject(binding)) return []
    const entry = binding as Readonly<Record<string, unknown>>
    const memberId = stringField(entry, "memberId")
    return memberId ? [{ enabled: entry.enabled !== false, memberId }] : []
  })
}

/**
 * Resolves a game server reference to its full ID. Requests normally carry
 * the full ID, which needs no lookup; a short ID or name is looked up.
 */
export type InstanceResolver = (reference: string) => string | Promise<string>

/** The managed volumes an App mounts or its configuration names, by ID. */
export type AppVolumesResolver = (
  appId: string
) => ReadonlyArray<string> | Promise<ReadonlyArray<string>>

/** The Apps that own or use a volume, by its ID. */
export type VolumeAppsResolver = (
  volumeId: string
) => ReadonlyArray<string> | Promise<ReadonlyArray<string>>

/**
 * The locks a control request takes for its whole run, or null for requests
 * that change nothing a lane guards. Requests that hand work to a background
 * worker, such as backups and provisioning, take none here: the worker locks
 * the work itself when it runs it.
 */
export function controlRequestLocks(
  operation: RelayControlOperation,
  payload: Readonly<Record<string, unknown>>,
  resolveInstance: InstanceResolver,
  resolveAppVolumes: AppVolumesResolver,
  readTunnel?: TunnelReader,
  isFrozen?: FrozenResourceCheck
): ReadonlyArray<LaneLock> | Promise<ReadonlyArray<LaneLock>> | null {
  const instance = (
    locks: (id: string) => Array<LaneLock>,
    field = "instanceId"
  ) => {
    const reference = stringField(payload, field)
    return reference === null
      ? null
      : withInstance(resolveInstance(reference), locks)
  }
  const app = (locks: (id: string) => Array<LaneLock>, field = "appId") => {
    const id = stringField(payload, field)
    return id === null ? null : locks(id)
  }
  // With every volume the App mounts, held shared.
  const appWithVolumes = (
    locks: (id: string) => Array<LaneLock>,
    field = "appId"
  ) => {
    const id = stringField(payload, field)
    if (id === null) return null
    return Promise.resolve(resolveAppVolumes(id)).then((volumeIds) => [
      ...locks(id),
      ...volumeReferenceLocks(volumeIds),
    ])
  }
  const database = (
    locks: (id: string) => Array<LaneLock>,
    field = "databaseId"
  ) => {
    const id = stringField(payload, field)
    return id === null ? null : locks(id)
  }
  const fileRoot = () => {
    const rootId = stringField(payload, "instanceId")
    return rootId === null ? null : fileRootWriteLocks(rootId, resolveInstance)
  }

  switch (operation) {
    // Reads, session bookkeeping, and Relay-wide settings that no lane guards.
    case "relay.snapshot":
    case "relay.kiln-watch.read":
    case "relay.kiln-watch.test":
    case "relay.log-drain.read":
    case "relay.tunnel.open":
    case "relay.system.inspect":
    case "relay.update.status":
    case "relay.resources.read":
    case "relay.capacity.read":
    case "relay.volumes.read":
    case "relay.docker.policy.read":
    case "relay.docker.storage":
    case "relay.rename":
    case "relay.audit.list":
    case "tunnel.list":
    case "tunnel.state":
    case "relay.host.read":
    case "relay.host.filesystem.inspect":
    case "relay.proxy.read":
    case "relay.web.reach":
    case "relay.uptime.check":
    case "relay.proxy.config.read":
    case "relay.pairing.create":
    case "relay.pairing.list":
    case "relay.pairing.revoke":
    case "relay.clients.list":
    case "relay.clients.update":
    case "relay.clients.revoke":
    case "relay.platform.read":
    // Inventories read images and the host's package databases, and run
    // one at a time in their own helper.
    case "relay.security.targets":
    case "relay.security.inventory":
    case "relay.security.cancel":
    // Asks the package manager what's new, changing only its package lists.
    case "relay.host.packages.read":
    case "relay.platform.database.read":
    // Reads Kiln's installation record, which changes only from the
    // Relay's command line or under its own lock.
    case "relay.platform.recovery.read":
    case "relay.installation.read":
    case "browser.authorization.revise":
    case "brick.catalog":
    case "brick.recipe":
    case "database.list":
    case "database.inspect":
    case "database.resources.read":
    case "database.data.read":
    case "app.list":
    case "app.resources.read":
    case "instance.image.check":
    case "instance.resources.read":
    case "instance.files.list":
    case "instance.files.directory.list":
    case "instance.files.directory.sizes":
    case "instance.files.search":
    case "instance.files.stat":
    case "instance.files.read":
    case "instance.icon.read":
    case "instance.files.database.read":
    case "instance.console.history":
    case "instance.logs.share":
    case "instance.deployment.read":
    case "instance.network.routes.read":
    case "instance.network.routes.check":
    case "instance.network.primaries.carried":
    // Port leases are their own reservation, with their own lock.
    case "instance.network.ports.reserve":
    case "instance.network.ports.release":
      return null

    // The streamer is shared infrastructure; its tickets and streams are
    // interactive sessions like terminals.
    case "relay.desktop.attach":
      return [exclusive(laneKeys.desktop)]
    case "relay.desktop.read":
    case "relay.desktop.heartbeat":
    case "relay.desktop.detach":
      return null

    // Terminals are interactive sessions, coordinated by their own registry.
    // Opening one waits in its instance's lane itself.
    case "terminal.attach":
    case "terminal.heartbeat":
    case "terminal.detach":
    case "terminal.write":
    case "terminal.claim":
    case "terminal.restart":
      return null

    // Restarting or repairing Kiln's services, one change at a time, as the
    // Relay's own passes over them run.
    case "relay.platform.action":
      return [exclusive(laneKeys.platform)]
    // Writing Hearth's database waits out a restart or repair of it.
    case "relay.platform.database.write":
      return [shared(laneKeys.platform)]
    // Kiln's services and backups are found by the installation ID.
    case "relay.installation.replace":
      return [exclusive(laneKeys.platform)]

    // Keeping the installation's settings, one write of the file at a time.
    case "relay.settings.write":
      return [exclusive(laneKeys.settings)]

    // Keeping what Hearth says of the watch, one write of the file at a time.
    case "relay.kiln-watch.write":
    case "relay.kiln-watch.hold":
      return [exclusive(laneKeys.kilnWatch)]

    case "relay.log-drain.write":
      return [exclusive(laneKeys.logDrain)]

    case "relay.host.filesystem.expand":
      return [exclusive(laneKeys.allocations)]

    // The host holds the run itself, and answers that one is going.
    case "relay.host.packages.update":
      return [exclusive(laneKeys.hostPackages)]

    // Updates and restarts replace the Relay itself and reserve themselves.
    case "relay.update.apply":
    case "relay.restart":
    case "relay.restart.wait.end":
    case "relay.host.restart":
    case "relay.host.files.mount":
      return null

    case "relay.docker.policy.write":
      return [exclusive(laneKeys.settings)]

    // Each part of a cleanup admits itself (docker-cleanup.ts).
    case "relay.docker.cleanup":
      return null

    // Background work locks itself when the worker runs it.
    case "backup.task.enqueue":
    case "backup.task.cancel":
    // It takes the locks its restore held, in its own step.
    case "backup.restore.resolve":
    case "backup.restore.unfinished":
    case "backup.task.list":
    // A transfer packs its source and installs its pull in lanes of its own.
    case "transfer.source.prepare":
    case "transfer.source.get":
    case "transfer.source.discard":
    case "transfer.pull.start":
    case "transfer.pull.get":
    case "transfer.pull.cancel":
    // Measuring a root reads it beside whatever else runs.
    case "transfer.space":
    case "schedule.apply":
    case "schedule.run":
    case "schedule.remove":
    case "schedule.overview":
    case "schedule.outcomes":
    // Provisioning only records and claims jobs; the worker takes each new
    // instance's locks for the create itself.
    case "instance.provision.prepare":
    case "instance.provision.claim":
    case "instance.provision.cancel":
    case "database.provision.prepare":
    case "database.provision.claim":
    case "database.provision.cancel":
    case "app.provision.prepare":
    case "app.provision.claim":
    case "app.provision.cancel":
      return null

    // A new game server's ID is chosen as its request arrives (index.ts).
    // Its create takes the routes itself, once its image is downloaded, to
    // rewrite the Relay's CoreDNS.
    case "instance.create":
      return instance(instanceReplaceLocks)

    // Looks up how an earlier change went.
    case "operation.get":
      return null

    // Holding the Relay paused changes no resource; the lanes refuse work
    // while it holds.
    case "relay.pause.write":
      return null

    // Requests the Relay sends Hearth, never the other way.
    case "hearth.terminal.output":
    case "sftp.authorization.resolve":
    case "schedule.backup.take":
    case "backup.repository.access":
      return null

    case "relay.proxy.write":
    case "relay.proxy.trial":
    // May write the bundled Traefik's routes again.
    case "relay.certificates.check":
    case "relay.certificates.release":
      return [exclusive(laneKeys.routes)]
    case "relay.storage.sync":
      return [exclusive(laneKeys.storage)]
    case "relay.volumes.create":
    case "relay.volumes.rename":
    case "relay.volumes.delete": {
      const id = stringField(payload, "id")
      return id ? [exclusive(laneKeys.volume(id))] : null
    }
    // Recording that configurations name volumes waits for a deletion of
    // one to finish, and a deletion waits for the record, so neither misses
    // the other.
    // Waits for deletions and imports itself (RelayVolumes), even while the
    // Relay is paused.
    case "relay.volumes.references.hold":
      return null
    case "relay.volumes.references.import": {
      const apps = Array.isArray(payload.apps) ? payload.apps : []
      return volumeReferenceLocks(
        apps.flatMap((app: unknown) =>
          Predicate.isObject(app) ? stringArray(app.volumeIds) : []
        )
      )
    }
    // Serving names also maintains private proxies on the Apps' networks.
    case "tunnel.dns": {
      const reference = stringField(payload, "id")
      if (reference === null) return null
      return Promise.resolve(resolveInstance(reference)).then(async (id) => {
        const saved = ((await readTunnel?.(id)) ?? []).filter(
          (binding) => binding.httpsPort
        )
        return [
          ...instanceReplaceLocks(id),
          ...tailscaleMemberLocks(saved, saved, isFrozen),
        ]
      })
    }
    // Applying a stack joins and leaves members, and removing one leaves
    // them all, so each waits for those members' power changes, as theirs
    // wait for it. A stack runs as a game server of its own.
    case "tunnel.apply":
    case "tunnel.remove": {
      const reference = stringField(payload, "id")
      if (reference === null) return null
      const resolved = resolveInstance(reference)
      return Promise.resolve(resolved).then(async (stackId) => [
        ...instanceReplaceLocks(stackId),
        ...tailscaleMemberLocks(
          (await readTunnel?.(stackId)) ?? [],
          operation === "tunnel.apply"
            ? requestedTailscaleBindings(payload)
            : null,
          isFrozen
        ),
      ])
    }

    case "database.wipe":
    case "database.delete":
      return database(databaseDeleteLocks)
    case "database.credentials.rotate":
    case "database.dump.import":
    case "database.data.write":
      return database(databaseLocks)
    case "database.dump.export":
      return database(databaseReadLocks)
    // Opening or closing one saves it and removes its gate; Traefik's
    // routes follow in a turn of their own.
    case "database.public.write":
      return database(databaseLocks)
    // A connection changes the database and what joins it: a game server's
    // or App's running containers, or another database's.
    case "database.network.write": {
      const databaseId = stringField(payload, "databaseId")
      const member = Predicate.isObject(payload.member)
        ? (payload.member as Readonly<Record<string, unknown>>)
        : null
      const memberId = member && stringField(member, "id")
      if (databaseId === null || !member || memberId === null) return null
      switch (member.kind) {
        case "instance":
          return withInstance(resolveInstance(memberId), (id) => [
            ...databaseLocks(databaseId),
            ...instanceLifecycleLocks(id),
          ])
        case "app":
          return [...databaseLocks(databaseId), ...appLifecycleLocks(memberId)]
        case "database":
          return [...databaseLocks(databaseId), ...databaseLocks(memberId)]
        default:
          return null
      }
    }
    // Only records connections, beside other work on the Apps and databases
    // it names, so it waits for none of it; deleting any of them waits for
    // it, and it for them.
    case "database.network.import": {
      const apps = Array.isArray(payload.apps) ? payload.apps : []
      const appIds = new Set<string>()
      const databaseIds = new Set<string>()
      for (const app of apps) {
        if (!Predicate.isObject(app)) continue
        const entry = app as Readonly<Record<string, unknown>>
        const appId = stringField(entry, "appId")
        if (appId) appIds.add(appId)
        if (!Array.isArray(entry.databaseIds)) continue
        for (const id of entry.databaseIds) {
          if (typeof id === "string" && id.length > 0) databaseIds.add(id)
        }
      }
      return [
        ...[...appIds].map((id) => shared(laneKeys.app(id))),
        ...[...databaseIds].map((id) => shared(laneKeys.database(id))),
      ]
    }

    // Stops the running build beside it, which holds the App's lifecycle,
    // so a deletion needn't wait for the build it removes.
    case "app.deployment.abort":
      return app((id) => [shared(laneKeys.app(id))])
    // Clears its routes once the App is gone, in a nested step; it waits
    // for any restore of a volume it mounts or owns.
    case "app.delete":
      return appWithVolumes((id) => [
        ...appReplaceLocks(id),
        shared(laneKeys.storage),
      ])
    // Apart from the App's lifecycle, so saving its configuration never
    // waits behind a deployment.
    // Makes the volumes its Compose file's keys are kept on, each alone,
    // and names them as the App's, as recording what it mounts does.
    case "app.volumes.keep":
      return app((id) => [
        shared(laneKeys.app(id)),
        exclusive(laneKeys.appVolumes(id)),
        ...stringArray(payload.keys).map((key) =>
          exclusive(laneKeys.volume(composeVolumeId(id, key)))
        ),
      ])
    case "app.volumes.write":
      return app((id) => [
        shared(laneKeys.app(id)),
        exclusive(laneKeys.appVolumes(id)),
        ...volumeReferenceLocks(stringArray(payload.volumeIds)),
      ])

    // These replace the server's container or files, so they wait for
    // everything else on it, live backups included. Each takes the routes
    // itself for the step that rewrites the Relay's CoreDNS.
    case "instance.startup.write":
    case "instance.delete":
      return instance(instanceReplaceLocks)
    // These recreate the container with new labels, as a start does.
    case "instance.network.databases.remove":
      return instance(instanceLifecycleLocks)
    // Resource limits, each kind by its own locks. A game server's are
    // saved for its next restart, so they leave the container alone but
    // wait for one in progress, which clears what it applied; taking the
    // node's allocations happens in its turn, once its files are measured.
    // A database's are checked against every instance's and applied
    // together, holding the node's allocations. An App's reserve capacity
    // in a nested step, inside its lifecycle lock.
    case "instance.limits.write":
      switch (stringField(payload, "kind")) {
        case "instance":
          return instance(instanceLifecycleLocks, "id")
        case "database":
          return database(
            (id) => [...databaseLocks(id), exclusive(laneKeys.allocations)],
            "id"
          )
        case "app":
          return app(appLifecycleLocks, "id")
        default:
          return null
      }
    case "instance.rename":
      return instance((id) => [
        shared(laneKeys.instance(id)),
        exclusive(laneKeys.instanceMetadata(id)),
      ])
    // Power for a game server, database or App, each by its kind. Starting
    // an App reads what it mounts (see appStartLocks), as scheduled App power
    // does.
    case "instance.action": {
      const action = stringField(payload, "action") ?? ""
      switch (stringField(payload, "kind")) {
        case "instance":
          return instance(
            (id) => resourcePowerLocks("instance", id, action),
            "id"
          )
        case "app":
          return appWithVolumes(appLifecycleLocks, "id")
        case "database":
          return database(
            (id) => resourcePowerLocks("database", id, action),
            "id"
          )
        case "tunnel": {
          const id = stringField(payload, "id")
          return id ? resourcePowerLocks("tunnel", id, action) : null
        }
        default:
          return null
      }
    }
    // Deploying again, each kind by its own locks. A game server's and a
    // database's replace the container, so each waits for everything else
    // on it. An App's only
    // checks and records the deployment; its worker takes the App's
    // lifecycle lock for the build itself.
    case "instance.deploy":
      switch (stringField(payload, "kind")) {
        case "instance":
          return instance(instanceReplaceLocks, "id")
        case "database":
          return database(databaseLocks, "id")
        case "app":
          return app(appLifecycleLocks, "id")
        // Its containers made again, as applying it does.
        case "tunnel": {
          const id = stringField(payload, "id")
          return id ? instanceReplaceLocks(id) : null
        }
        default:
          return null
      }
    case "instance.console.write":
    case "instance.console.complete":
      return instance(instanceLifecycleLocks)
    case "instance.network.ports.write":
      return instance((id) => [
        ...instanceLifecycleLocks(id),
        exclusive(laneKeys.routes),
      ])
    // The carried primary routes Hearth has taken, beside the routes.
    case "instance.network.primaries.forget":
      return [exclusive(laneKeys.routes)]
    // An instance's web routes, whatever kind's they are: held with its
    // lifecycle, and with every route on the Relay, which they mustn't
    // collide with.
    case "instance.network.routes.write":
      switch (stringField(payload, "kind")) {
        case "instance":
          return instance(
            (id) => [...instanceLifecycleLocks(id), exclusive(laneKeys.routes)],
            "id"
          )
        case "app":
          return app(
            (id) => [...appLifecycleLocks(id), exclusive(laneKeys.routes)],
            "id"
          )
        default:
          return null
      }
    case "instance.files.write":
    case "instance.files.put":
    case "instance.files.upload-url":
    case "instance.files.mutate.result":
    case "instance.files.database.write":
      return fileRoot()

    // Freezing a resource for its deletion, or letting it go, waits for
    // everything running on it, as replacing it does.
    case "resource.freeze":
    case "resource.unfreeze": {
      const kind = stringField(payload, "kind")
      const id = stringField(payload, "id")
      if (kind === null || id === null) return null
      return resourceReplaceLocks(kind, id, resolveInstance)
    }
  }
}

/** Replacing a whole resource of any kind: everything on it waits. */
export function resourceReplaceLocks(
  kind: string,
  id: string,
  resolveInstance: InstanceResolver
): ReadonlyArray<LaneLock> | Promise<ReadonlyArray<LaneLock>> | null {
  switch (kind) {
    case "instance":
      return withInstance(resolveInstance(id), instanceReplaceLocks)
    case "app":
      return appReplaceLocks(id)
    case "database":
      return databaseLocks(id)
    case "volume":
      return [exclusive(laneKeys.volume(id))]
    default:
      return null
  }
}

function withInstance(
  resolved: string | Promise<string>,
  locks: (id: string) => ReadonlyArray<LaneLock>
): ReadonlyArray<LaneLock> | Promise<ReadonlyArray<LaneLock>> {
  return typeof resolved === "string"
    ? locks(resolved)
    : resolved.then((id) => locks(id))
}

function volumeReferenceLocks(
  volumeIds: ReadonlyArray<string>
): Array<LaneLock> {
  return [...new Set(volumeIds)].map((id) => shared(laneKeys.volume(id)))
}

function stringArray(value: unknown): Array<string> {
  return Array.isArray(value) ? value.filter(Predicate.isString) : []
}

function stringField(
  payload: Readonly<Record<string, unknown>>,
  field: string
): string | null {
  const value = payload[field]
  return typeof value === "string" && value.length > 0 ? value : null
}
