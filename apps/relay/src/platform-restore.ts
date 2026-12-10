/**
 * `kiln-relay platform restore`: puts a platform backup back.
 *
 * On a new machine it first takes back what the backup carries, the
 * installation's record and the Relay's identity, so it's the same Kiln on
 * the same Relay. On a machine that has that Kiln, it first saves what's in
 * the database, so the restore can be undone with another. Where this Relay
 * runs Kiln it then holds Hearth stopped, replaces the database with the
 * backup's, and lets Hearth run; where something else does, such as Coolify,
 * Hearth is stopped and started there.
 *
 * A Relay in platform mode that serves a Kiln something else ran, given a
 * backup of that Kiln it made, becomes its platform Relay: it keeps its own
 * data, takes the record from the backup, and restores into a database of
 * its own, leaving the old one as it was. `--move` says that's meant, and
 * stops a restore onto data that isn't that Relay's, such as another volume.
 *
 * Nothing records how far it got. Every step can be repeated, so one that
 * fails or is stopped is run again from the start, and Hearth stays stopped
 * until one finishes.
 */
import { randomUUID } from "node:crypto"
import { mkdir, readFile, rm } from "node:fs/promises"
import { join } from "node:path"

import {
  decodeRecoveryCode,
  relayProxySettingsSchema,
} from "@workspace/contracts"
import { Effect, Predicate, Redacted, Result } from "effect"

import type { RelayConfig } from "./config.js"
import type { DockerEngine } from "./docker-engine.js"
import { writeFileAtomic } from "./effect/atomic-file.js"
import {
  fingerprint,
  readRelayIdentityMaterial,
  writeRelayIdentityMaterial,
} from "./effect/identity.js"
import type { RelayStateStore } from "./effect/state.js"
import {
  loadRelayTls,
  readRelayCertificateAuthority,
  writeRelayCertificateAuthority,
} from "./effect/tls.js"
import {
  forgetHostedKiln,
  type HostedKiln,
  readHostedKiln,
} from "./hosted-kiln.js"
import { forgetProvenHearth, savedInstallationId } from "./installation.js"
import {
  DEFAULT_BIND_ADDRESS,
  defaultHearthImage,
  hearthsWithSecrets,
  ownContainer,
  platformInputs,
  platformInstall,
  platformNames,
  provenHearthRunning,
  reconcilePlatform,
  stopProvenHearth,
  withPlatformRestoreHold,
} from "./platform.js"
import {
  platformBackupKey,
  savePlatformBackupKey,
} from "./platform-backup-key.js"
import {
  clearPlatformStaging,
  createEncryptedPlatformBackup,
  hearthTable,
  platformBackupOpensWith,
  readPlatformBackupRecovery,
  restoreEncryptedPlatformBackup,
  runsOnNewMachine,
} from "./platform-backups.js"
import {
  collectPlatformRecovery,
  type PlatformRecovery,
} from "./platform-recovery.js"
import {
  PlatformError,
  platformDirectory,
  readOptional,
  readPlatformState,
  updatePlatformState,
  withPlatformLock,
  writePlatformState,
  type PlatformState,
} from "./platform-state.js"
import { readRestoreOutcome, saveRestoreOutcome } from "./restore-outcome.js"

export interface PlatformRestoreInput {
  readonly config: RelayConfig
  readonly engine: DockerEngine
  readonly environment?: NodeJS.ProcessEnv
  /**
   * Kiln moves under the Relay whose data this is, so the backup must be one
   * that Relay made.
   */
  readonly move?: boolean
  /** Told as the database starts to change, with where it was saved. */
  readonly onReplace?: (undo: string | null) => void
  readonly print: (text: string) => void
  /** Asked for only when this machine doesn't have the Kiln already. */
  readonly recoveryCode: () => Promise<string>
  readonly source: string
  readonly state: RelayStateStore["Service"]
  /** Replaces a database that can't be saved first. */
  readonly withoutUndo?: boolean
}

export const restorePlatform = Effect.fn("Relay.platform.restore")(function* (
  given: PlatformRestoreInput
) {
  const existing = yield* readPlatformState(given.config.dataDirectory)
  // A Relay whose Kiln was named by KILN_INSTALLATION_ID on the container it
  // ran in before has no ID in this one. The Hearth that proved itself
  // beside it has it, and with it this Relay's key and what it saved.
  const input: PlatformRestoreInput =
    existing ||
    given.config.mode !== "platform" ||
    given.config.installationId ||
    !given.config.provenHearth
      ? given
      : {
          ...given,
          config: {
            ...given.config,
            installationId: given.config.provenHearth.installationId,
          },
        }
  const { config, engine, print, source } = input
  if (!existing && config.mode !== "platform") {
    if (input.move) {
      return yield* new PlatformError({
        reason:
          "Kiln moves under a Relay in platform mode. Start this one with KILN_RELAY_MODE=platform, then run this again.",
      })
    }
    if (!config.installationId) {
      return yield* new PlatformError({
        reason:
          "Kiln doesn't run beside this Relay. To restore it on a new machine, run the installer there with --restore.",
      })
    }
    const hosted = yield* readHostedKiln(input.state, config.installationId)
    // As a restore by another process of this Relay also does.
    return yield* withPlatformLock(
      config.dataDirectory,
      restoreBeside(input, config.installationId, hosted),
      { waitMs: 0 }
    )
  }
  const key = existing
    ? existing.secrets.platformBackupKey
    : yield* keyWithoutRecord(input)
  const { manifest, recovery } = yield* Effect.tryPromise({
    try: () => readPlatformBackupRecovery(key, source),
    catch: (cause) =>
      unreadableBackup(
        source,
        cause,
        existing ? "this Kiln's key" : "this recovery code"
      ),
  })
  if (existing && existing.installationId !== manifest.installationId) {
    return yield* new PlatformError({
      reason: `That backup is of another Kiln (${manifest.installationId}), and this machine has ${existing.installationId}. Restore it on a machine without Kiln.`,
    })
  }
  print(`Opened the backup of Kiln ${manifest.installationId}`)
  // A move stopped after the record was written is checked again as it's
  // run again: nothing kept what it was started with from changing since.
  if (existing && input.move) {
    if (!recovery) {
      return yield* new PlatformError({
        reason:
          "That backup is from before Kiln's backups carried what a move is checked against. Move with a backup made on this release.",
      })
    }
    const identity = yield* readRelayIdentityMaterial(config).pipe(
      Effect.catch(() => Effect.succeed(null))
    )
    if (identity?.id !== recovery.relay.identity.id) {
      return yield* new PlatformError({ reason: NOT_ITS_DATA })
    }
    yield* refuseOtherNamespace(config, recovery)
    yield* refuseWhileVolumeShared(config, engine)
  }
  const keyring = (existing ?? recovery?.installation)?.secrets.authSecrets
  if (keyring) {
    yield* refuseWhileHearthRuns(
      input,
      keyring,
      existing?.names.hearth ?? platformNames(config).hearth
    )
  }
  const installed =
    existing ?? (yield* putBack(input, recovery, manifest.installationId))

  // Its own key and ID, which the running Relay takes from the same record.
  const restoreConfig: RelayConfig = {
    ...config,
    installationId: installed.installationId,
    installationIdConfigured: true,
    platformBackupKey: Redacted.make(key),
  }
  yield* updatePlatformState(config.dataDirectory, (current) => ({
    ...current,
    // The database may have been lost: a missing one starts empty.
    databaseInitializedAt: null,
    phase: "maintenance",
  }))
  const held = yield* reconcilePlatform({ config: restoreConfig, engine })
  if (held.issue) {
    return yield* new PlatformError({
      reason: `${held.issue}. Hearth is stopped until a restore finishes; run this again`,
    })
  }

  const saved = yield* withPlatformRestoreHold(
    config,
    Effect.gen(function* () {
      // Before saving anything, which may need the room.
      yield* Effect.tryPromise(() => clearPlatformStaging(config))
      const undo =
        existing && !input.withoutUndo
          ? yield* saveDatabase(
              restoreConfig,
              input.state,
              existing.installationId,
              // One that started with Hearth held stopped may have part of
              // another's import in its database.
              existing.phase === "ready"
                ? "Start Hearth again with `kiln-relay platform start-hearth`"
                : "Run this again once that's fixed"
            )
          : null
      if (undo) print(`Saved what was here to ${undo}`)
      print("Restoring Kiln's database")
      const afterwards =
        (yield* ownRelayAddress(restoreConfig, installed)) +
        kilnAddress(installed)
      yield* Effect.tryPromise({
        try: () =>
          restoreEncryptedPlatformBackup(
            restoreConfig,
            source,
            installed.installationId,
            {
              afterwards,
              beforeImport: async () => input.onReplace?.(undo),
              tablePrefix: installed.database.tablePrefix ?? null,
            }
          ),
        catch: (cause) =>
          new PlatformError({
            reason: `Couldn't restore Kiln's database: ${cause instanceof Error ? cause.message : String(cause)}`,
            cause,
          }),
      }).pipe(
        Effect.tapError(() =>
          Effect.sync(() =>
            print("Hearth is stopped until a restore finishes. Run this again.")
          )
        )
      )
      return undo
    })
  )
  // Hearth sends those in the database that's there now.
  yield* input.state.schedules.forget()
  const restored = yield* updatePlatformState(
    config.dataDirectory,
    (current) => ({ ...current, phase: "ready" })
  )
  // One that started with Hearth held stopped may follow a run that replaced
  // part of the database, so what it saved may not be what to go back to.
  const undo = existing?.phase === "ready" ? saved : null
  yield* saveRestoreOutcome(input.state, {
    at: new Date().toISOString(),
    backupCreatedAt: manifest.createdAt,
    error: null,
    undo,
  })
  print(`Restored Kiln from its backup of ${manifest.createdAt}`)
  if (undo) print(`To undo: kiln-relay platform restore ${undo}`)
  return restored
})

/**
 * A restore Hearth asked for, which can't watch it: stops Hearth where
 * something else runs it, restores, and starts Hearth again. One that fails
 * with part of the database replaced puts back what was there first. Should
 * that fail too, Hearth is left stopped rather than started on half of one.
 */
export const restoreForHearth = Effect.fn("Relay.platform.restoreForHearth")(
  function* (
    input: Pick<PlatformRestoreInput, "config" | "engine" | "source" | "state">,
    backupCreatedAt: string
  ) {
    const { config, engine, state } = input
    const { installationId } = config
    const installed = yield* readPlatformState(config.dataDirectory)
    // It starts Hearth again below, which another restore may hold stopped.
    if (installed && installed.phase !== "ready") {
      return yield* new PlatformError({
        reason: "Hearth is held stopped, as by a restore on the Relay's host",
      })
    }
    const hosted = installationId
      ? yield* readHostedKiln(state, installationId)
      : null
    const earlier = yield* readRestoreOutcome(state)
    const replaced: Array<string | null> = []
    const restore = (source: string, withoutUndo: boolean) => {
      const restoring: PlatformRestoreInput = {
        ...input,
        onReplace: (undo) => {
          replaced.push(undo)
        },
        print: () => {},
        recoveryCode: async () => "",
        source,
        withoutUndo,
      }
      return installed || !installationId
        ? restorePlatform(restoring)
        : restoreBeside(restoring, installationId, hosted)
    }
    const restoreOrPutBack = Effect.gen(function* () {
      const startHearth = installed
        ? Effect.void
        : yield* stopProvenHearth(engine, config)
      const failure = yield* restore(input.source, false).pipe(
        Effect.as(null),
        Effect.catch((cause) =>
          Effect.succeed(
            cause instanceof Error ? cause : new Error(String(cause))
          )
        )
      )
      if (failure) {
        const [undo] = replaced
        yield* Effect.logError(`Kiln's restore failed: ${failure.message}`)
        if (undo) {
          yield* restore(undo, true)
        } else if (replaced.length > 0) {
          return yield* Effect.fail(failure)
        } else if (installed) {
          yield* updatePlatformState(config.dataDirectory, (current) => ({
            ...current,
            phase: "ready",
          }))
        }
      }
      yield* startHearth
      if (failure) {
        yield* saveRestoreOutcome(state, {
          at: new Date().toISOString(),
          backupCreatedAt,
          error: failure.message,
          // What's there is what it was, so what undoes that still does.
          undo: earlier?.undo ?? null,
        })
      }
    })
    // Held whole where something else runs Hearth, so a restore on the host
    // doesn't start between its steps.
    yield* installed
      ? restoreOrPutBack
      : withPlatformLock(config.dataDirectory, restoreOrPutBack)
  }
)

// Where the undo copy of a restore that hasn't finished is, so one run again
// keeps what was there first rather than what the failed one left.
const UNDO_METADATA_KEY = "platform_restore_undo"

/** Whether Kiln's database may hold part of a restore that hasn't finished. */
export const restoreUnfinished = Effect.fnUntraced(function* (
  config: Pick<RelayConfig, "dataDirectory">,
  state: RelayStateStore["Service"]
) {
  const installed = yield* readPlatformState(config.dataDirectory)
  return installed
    ? installed.phase === "maintenance"
    : Boolean(yield* state.getMetadata(UNDO_METADATA_KEY))
})

/**
 * Replaces the database of a Kiln something else runs, with Hearth stopped
 * there. A backup made with another key, as on a machine since lost, asks for
 * its recovery code, and that key is Kiln's from then on: the restored
 * Hearth's code is the one people saved.
 */
const restoreBeside = Effect.fnUntraced(function* (
  {
    config,
    engine,
    onReplace,
    print,
    recoveryCode,
    source,
    state,
    withoutUndo,
  }: PlatformRestoreInput,
  installationId: string,
  hosted: HostedKiln | null
) {
  // What went wrong as its own message, which `tryPromise` alone hides.
  const attempt = <T>(run: () => Promise<T>) =>
    Effect.tryPromise({
      try: run,
      catch: (cause) =>
        new PlatformError({
          reason: cause instanceof Error ? cause.message : String(cause),
          cause,
        }),
    })
  if (yield* provenHearthRunning(engine, config)) {
    return yield* new PlatformError({
      reason:
        "Hearth is running. Stop it where it's deployed, such as in Coolify, then run this again.",
    })
  }
  const opensWith = (key: string) =>
    attempt(() => platformBackupOpensWith(key, source))
  const own = yield* platformBackupKey(config, state)
  const opens = own !== null && (yield* opensWith(own))
  if (!opens) print("This backup was made with another recovery code")
  const key = opens ? own : yield* keyFromCode(recoveryCode)
  if (!opens && !(yield* opensWith(key))) {
    return yield* new PlatformError({
      reason:
        "That backup doesn't open with this recovery code, or it's damaged",
    })
  }
  // What's saved to undo this opens with the key Kiln has afterwards.
  const restoreConfig: RelayConfig = {
    ...config,
    platformBackupKey: Redacted.make(key),
  }
  const earlier = yield* state.getMetadata(UNDO_METADATA_KEY)
  const undo = withoutUndo
    ? null
    : earlier ||
      (yield* saveDatabase(
        restoreConfig,
        state,
        installationId,
        "Start Hearth again where it's deployed"
      ))
  if (undo && !earlier) print(`Saved what was here to ${undo}`)
  print("Restoring Kiln's database")
  const manifest = yield* attempt(() =>
    restoreEncryptedPlatformBackup(restoreConfig, source, installationId, {
      // A try that stopped before this left the database as it was, so Hearth
      // may have run since, and the next saves what's there itself.
      beforeImport: async () => {
        if (undo) {
          await Effect.runPromise(state.setMetadata(UNDO_METADATA_KEY, undo))
        }
        onReplace?.(undo)
      },
      tablePrefix: hosted?.tablePrefix ?? null,
    })
  )
  if (!opens) yield* savePlatformBackupKey(state, installationId, key)
  // Hearth sends those in the database that's there now.
  yield* state.schedules.forget()
  yield* state.setMetadata(UNDO_METADATA_KEY, "")
  yield* saveRestoreOutcome(state, {
    at: new Date().toISOString(),
    backupCreatedAt: manifest.createdAt,
    error: null,
    undo,
  })
  print(`Restored Kiln from its backup of ${manifest.createdAt}`)
  if (undo) print(`To undo: kiln-relay platform restore ${undo}`)
})

const keyFromCode = Effect.fnUntraced(function* (
  recoveryCode: () => Promise<string>
) {
  const key = decodeRecoveryCode(
    yield* Effect.tryPromise({
      try: recoveryCode,
      catch: (cause) =>
        new PlatformError({ reason: "Couldn't read the recovery code", cause }),
    })
  )
  if (key) return key
  return yield* new PlatformError({
    reason:
      "That isn't a Kiln recovery code. It starts with kiln-rk-; copy it again in full.",
  })
})

/**
 * The key a Relay without Kiln's record opens a backup with: the one it
 * keeps for the Kiln it runs beside, when that opens it, or else the
 * recovery code's.
 */
const keyWithoutRecord = Effect.fnUntraced(function* ({
  config,
  print,
  recoveryCode,
  source,
  state,
}: PlatformRestoreInput) {
  const own = yield* platformBackupKey(config, state)
  if (own !== null) {
    const opens = yield* Effect.tryPromise({
      try: () => platformBackupOpensWith(own, source),
      catch: (cause) => unreadableBackup(source, cause, "this Kiln's key"),
    })
    if (opens) return own
    print("This backup was made with another recovery code")
  }
  return yield* keyFromCode(recoveryCode)
})

function unreadableBackup(source: string, cause: unknown, key: string) {
  return new PlatformError({
    reason:
      Predicate.hasProperty(cause, "code") && cause.code === "ENOENT"
        ? `There's no backup at ${source}`
        : `That backup doesn't open with ${key}, or it's damaged`,
    cause,
  })
}

/**
 * Refuses while another Hearth of the Kiln being restored runs, other than
 * `own`, the one this Relay runs: one with a secret of its keyring, or, on a
 * Relay without Kiln's record, the one that proved it runs beside it. Two
 * Hearths with the same secrets must not run.
 */
const refuseWhileHearthRuns = Effect.fnUntraced(function* (
  { config, engine }: PlatformRestoreInput,
  keyring: string,
  own: string
) {
  const running = yield* hearthsWithSecrets(engine, keyring, own)
  if (running.length > 0 || (yield* provenHearthRunning(engine, config))) {
    return yield* new PlatformError({
      reason: `Hearth is running${running.length > 0 ? ` (${running.join(", ")})` : ""}. Stop it where it's deployed, such as in Coolify, then run this again.`,
    })
  }
})

/**
 * Makes this Relay the one the backup came from, and the platform Relay of
 * its Kiln. On a new machine it takes the backup's identity, TLS authority
 * and clients. The Relay the backup came from, which served that Kiln while
 * something else ran it, keeps those and everything else in its data, and
 * forgets what fights running Kiln itself. The record is written last, so a
 * Relay that has it has the rest, and a run stopped before it runs again.
 */
const putBack = Effect.fnUntraced(function* (
  input: PlatformRestoreInput,
  recovery: PlatformRecovery | null,
  installationId: string
) {
  const { config, engine, environment, state } = input
  if (!recovery) {
    return yield* new PlatformError({
      reason:
        "That backup is from before Kiln's backups carried what a new machine needs. It holds only the database, so restore it where that Kiln runs.",
    })
  }
  const identity = yield* readRelayIdentityMaterial(config).pipe(
    Effect.catch(() => Effect.succeed(null))
  )
  const same = identity?.id === recovery.relay.identity.id
  if (input.move && !same) {
    return yield* new PlatformError({ reason: NOT_ITS_DATA })
  }
  const clients = yield* state.listClients()
  // It served a Kiln something else ran, whatever clients it has left.
  const served =
    (yield* savedInstallationId(state)) !== null || config.provenHearth !== null
  // A new Relay has an identity before anything knows it by it; one that
  // ever served a Hearth is in use. One stopped partway has the backup's.
  const inUse = clients.length > 0 || served
  if (!same && inUse) {
    return yield* new PlatformError({
      reason:
        config.installationId === installationId
          ? "That backup was made by another Relay of this Kiln. Restore it on the Relay it came from, or on a machine without a Relay."
          : "This machine already has another Relay. Restore Kiln on a machine without one, or use another KILN_RELAY_RESOURCE_NAMESPACE and volume.",
    })
  }
  if (
    same &&
    config.installationId &&
    config.installationId !== installationId
  ) {
    return yield* new PlatformError({
      reason: `This Relay serves Kiln ${config.installationId} now, and that backup is of ${installationId}. Restore it on a machine without a Relay.`,
    })
  }
  if (same && served) yield* refuseOtherNamespace(config, recovery)
  if (inUse) yield* refuseWhileVolumeShared(config, engine)
  const inputs = platformInputs(environment)
  const { installation } = recovery
  if (!runsOnNewMachine(installation)) {
    return yield* new PlatformError({
      reason: `That Kiln's database ran on ${installation.database.image}. A Relay runs Kiln's database on MySQL, so restore it where Kiln has that database.`,
    })
  }
  // That address isn't this machine's, and every address would open up a
  // Hearth that wasn't.
  if (
    !inputs.bindAddress &&
    installation.hearth.bindAddress !== DEFAULT_BIND_ADDRESS
  ) {
    return yield* new PlatformError({
      reason: `That Kiln listened only on ${installation.hearth.bindAddress}. Say where it listens on this machine, with --bind when installing or with KILN_PLATFORM_HEARTH_BIND; ${DEFAULT_BIND_ADDRESS} is every address.`,
    })
  }
  const relayImage = yield* ownContainer(engine, config).pipe(
    Effect.map((own) => own?.Config.Image ?? null),
    Effect.catch(() => Effect.succeed(null))
  )
  // This release's Hearth, at the address it had unless given another.
  const restored: PlatformState = {
    ...installation,
    databaseInitializedAt: null,
    hearth: {
      ...installation.hearth,
      bindAddress: inputs.bindAddress ?? DEFAULT_BIND_ADDRESS,
      image:
        inputs.hearthImage ??
        defaultHearthImage(relayImage, config.gitRepository),
      url: inputs.url ? new URL(inputs.url).origin : installation.hearth.url,
    },
    // Set up here by this restore, however the backup's Kiln was installed.
    install: platformInstall(environment ?? process.env, true),
    names: platformNames(config),
    phase: "maintenance",
    relay: { host: config.advertisedHost, port: config.port },
  }
  // What this Relay has is newer than the backup: a client revoked since
  // stays revoked, even its last. It takes only what it lacks.
  if (!same) yield* writeRelayIdentityMaterial(config, recovery.relay.identity)
  if (
    recovery.relay.tlsAuthority &&
    (!same || !(yield* readRelayCertificateAuthority(config)))
  ) {
    yield* writeRelayCertificateAuthority(config, recovery.relay.tlsAuthority)
  }
  if (!inUse) yield* state.restoreClients(recovery.relay.clients)
  yield* adoptProxyMode(config)
  yield* forgetHostedKiln(state, installationId)
  yield* forgetProvenHearth(config, state)
  yield* withPlatformLock(
    config.dataDirectory,
    writePlatformState(config.dataDirectory, restored)
  )
  if (inUse) {
    input.print(
      "Kiln runs under this Relay from now on, which keeps the Apps, databases and routes it had"
    )
  }
  return restored
})

const NOT_ITS_DATA =
  "The data here isn't of the Relay that made that backup, so there's nothing for Kiln to move under. Use that Relay's data volume."

/**
 * Refuses a Relay started with another namespace than it had when it made
 * the backup: it finds what it runs by that name. A backup from before
 * backups carried the namespace says nothing, and isn't checked.
 */
const refuseOtherNamespace = Effect.fnUntraced(function* (
  config: Pick<RelayConfig, "resourceNamespace">,
  recovery: PlatformRecovery
) {
  const { namespace } = recovery.relay
  if (namespace === undefined || namespace === config.resourceNamespace) return
  const named = (value: string | null) =>
    value ? `KILN_RELAY_RESOURCE_NAMESPACE=${value}` : "no namespace"
  return yield* new PlatformError({
    reason: `This Relay ran with ${named(namespace)}, which names its Apps, databases and game servers, and it's started with ${named(config.resourceNamespace)} here, so it wouldn't find them. Start it as it ran, ${namespace ? `with --namespace ${namespace} when installing` : "without --namespace when installing"}, then run this again.`,
  })
})

/**
 * Refuses while another container runs on this Relay's data volume, such as
 * the Relay being moved under Kiln still running: two Relay processes must
 * not use one volume. A process that can't prove its own container can't
 * tell which volume is its own, so it stops rather than go on unchecked.
 */
const refuseWhileVolumeShared = Effect.fnUntraced(function* (
  config: RelayConfig,
  engine: DockerEngine
) {
  const own = yield* ownContainer(engine, config).pipe(
    Effect.catch(() => Effect.succeed(null))
  )
  if (!own) {
    return yield* new PlatformError({
      reason:
        "This can't tell which container it runs in, so it can't check that nothing else runs on this Relay's data. Set KILN_RELAY_CONTAINER to this container's name, then run this again.",
    })
  }
  // The mount its data is in, which may be a folder above it.
  const data = (own.Mounts ?? [])
    .filter(
      (mount) =>
        mount.Destination === config.dataDirectory ||
        config.dataDirectory.startsWith(
          `${mount.Destination.replace(/\/$/u, "")}/`
        )
    )
    .sort((a, b) => b.Destination.length - a.Destination.length)[0]
  // Data in the container's own filesystem is no other's.
  if (!data) return
  const sharing = (yield* engine.listContainers()).filter(
    (container) =>
      container.Id !== own.Id &&
      container.Mounts?.some((mount) =>
        data.Type === "volume"
          ? mount.Type === "volume" && mount.Name === data.Name
          : mount.Source === data.Source
      )
  )
  if (sharing.length === 0) return
  const names = sharing.map((container) =>
    (container.Names[0] ?? container.Id).replace(/^\//u, "")
  )
  return yield* new PlatformError({
    reason: `${names.join(", ")} still runs on this Relay's data volume. Stop it, then run this again.`,
  })
})

/**
 * The proxy settings the Relay keeps in its data pin its proxy mode once
 * written, and one that ran beside a Kiln something else ran may have had
 * another, such as Coolify's proxy terminating its TLS. Kiln's platform
 * Relay runs in the mode it's started with, so the saved mode becomes that;
 * the Traefik image and ACME email chosen stay. What was there is kept as
 * `proxy.json.before-platform`, for the Relay it was to go back to, by the
 * first run, since a run again finds what an earlier one wrote. Without one,
 * there were no settings. Settings it can't read are left for the Relay to
 * report as it starts.
 */
const adoptProxyMode = Effect.fnUntraced(function* (
  config: Pick<RelayConfig, "dataDirectory" | "proxyMode">
) {
  const path = join(config.dataDirectory, "proxy.json")
  const before = `${path}.before-platform`
  const text = yield* readOptional(() => readFile(path, "utf8"))
  if (text === null) return
  const kept = yield* readOptional(() => readFile(before, "utf8"))
  const parsed = Result.try(() => JSON.parse(text) as unknown)
  const saved = Result.isFailure(parsed)
    ? null
    : relayProxySettingsSchema.safeParse(parsed.success)
  const adopted =
    saved?.success && saved.data.mode !== config.proxyMode
      ? `${JSON.stringify({ ...saved.data, mode: config.proxyMode }, null, 2)}\n`
      : null
  yield* Effect.all([
    kept === null ? writeFileAtomic(before, text, 0o600) : Effect.void,
    adopted === null ? Effect.void : writeFileAtomic(path, adopted, 0o600),
  ]).pipe(
    Effect.mapError(
      (cause) =>
        new PlatformError({
          reason: "The Relay's proxy settings can't be saved",
          cause,
        })
    )
  )
})

/**
 * Where Hearth finds this Relay, for its restored database, which has where
 * the Relay was: on another machine, perhaps behind a proxy there, or
 * connecting to Hearth itself. Here Hearth connects to it on Kiln's network.
 */
const ownRelayAddress = Effect.fnUntraced(function* (
  config: RelayConfig,
  installation: PlatformState
) {
  const identity = yield* readRelayIdentityMaterial(config)
  // Made here when the backup's Relay had none, behind a proxy.
  const tls = yield* loadRelayTls(config)
  const origin = new URL(config.browserOrigin)
  const text = (value: string) =>
    `CONVERT(0x${Buffer.from(value, "utf8").toString("hex")} USING utf8mb4)`
  return `
UPDATE ${hearthTable(installation.database.tablePrefix ?? null, "relay")}
   SET hostname = ${text(origin.hostname)},
       port = ${Number(origin.port || 443)},
       use_tls = ${origin.protocol === "https:" ? 1 : 0},
       browser_origin = ${text(origin.origin)},
       relay_ca_certificate = ${tls?.caCertificatePem ? text(tls.caCertificatePem) : "NULL"},
       control_dial = 'hearth'
 WHERE fingerprint = ${text(fingerprint(identity.publicKeyPem))};
`
})

/**
 * Keeps Kiln at the address this Relay runs Hearth at, in place of the one
 * in the backup's settings, which is where Kiln was when it was made. A
 * backup from before the settings table has none to replace: Hearth adds it
 * from its container as it starts.
 */
function kilnAddress(installation: PlatformState): string {
  const table = hearthTable(
    installation.database.tablePrefix ?? null,
    "installation_setting"
  )
  const address = Buffer.from(installation.hearth.url, "utf8").toString("hex")
  return `
SET @kiln_address = IF(
  (SELECT COUNT(*) FROM information_schema.tables
   WHERE table_schema = DATABASE() AND table_name = '${table}') = 1,
  'INSERT INTO ${table} (name, value, updated_at)
   VALUES (''KILN_URL'', CONVERT(0x${address} USING utf8mb4), ${Date.now()})
   ON DUPLICATE KEY UPDATE value = VALUES(value), updated_at = VALUES(updated_at)',
  'DO 0');
PREPARE kiln_address FROM @kiln_address;
EXECUTE kiln_address;
DEALLOCATE PREPARE kiln_address;
`
}

/**
 * Saves the database as it is, as a platform backup in the Relay's data; null
 * when there's no database, as after one that stopped partway.
 */
const saveDatabase = Effect.fnUntraced(function* (
  config: RelayConfig,
  state: RelayStateStore["Service"],
  installationId: string,
  // What to do when it can't be saved, which stops the restore.
  otherwise: string
) {
  const path = join(
    platformDirectory(config.dataDirectory),
    `before-restore-${new Date().toISOString().replaceAll(/[:.]/gu, "-")}.kiln`
  )
  return yield* Effect.tryPromise({
    try: async () => {
      const recovery = await Effect.runPromise(
        collectPlatformRecovery(config, state)
      )
      await mkdir(platformDirectory(config.dataDirectory), {
        mode: 0o700,
        recursive: true,
      })
      await rm(path, { force: true })
      await createEncryptedPlatformBackup(
        config,
        {
          backupId: randomUUID(),
          maxBytes: null,
          target: { id: installationId, kind: "platform" },
        },
        path,
        { completed: 0, total: 0 },
        new AbortController().signal,
        withBackupKey(recovery, config.platformBackupKey)
      )
      return path
    },
    catch: (cause) => cause,
  }).pipe(
    Effect.catch((cause) => {
      const reason = cause instanceof Error ? cause.message : String(cause)
      return reason.includes("Unknown database")
        ? Effect.succeed(null)
        : Effect.fail(
            new PlatformError({
              reason: `Couldn't save what's in Kiln's database first, so nothing was restored: ${reason.replace(/\.$/u, "")}. ${otherwise}, or restore without saving it, with --without-undo`,
              cause,
            })
          )
    })
  )
})

// A restore from another recovery code's backup makes its key Kiln's, and
// that's what this is encrypted with, so it's also the one to come back with.
function withBackupKey(
  recovery: PlatformRecovery,
  platformBackupKey: Redacted.Redacted<string> | null
): PlatformRecovery {
  if (!platformBackupKey) return recovery
  const { installation } = recovery
  return {
    ...recovery,
    installation: {
      ...installation,
      secrets: {
        ...installation.secrets,
        platformBackupKey: Redacted.value(platformBackupKey),
      },
    },
  }
}
