import { Effect } from "effect"

import {
  getBackupCatalogRecordEffect,
  getRestoreForTaskEffect,
} from "@/effect/backups"
import { PermissionDeniedError } from "@/effect/errors"
import { kilnInstallationId } from "@/effect/installation"
import { promiseEffect } from "@/effect/promise"
import {
  isPlatformAdmin,
  listUserGrants,
} from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { hasBackupPermission } from "@/lib/backup-access"
import {
  backupKey,
  backupStorageSettingsKey,
  backupTargetKey,
} from "@/lib/backup-lanes"
import type { BackupCatalogRecord } from "@/effect/backups"
import type { BackupTarget } from "@workspace/contracts"
import type { BackupAction } from "@/lib/backup-target-permissions"
import {
  exclusive,
  lockAs,
  partKey,
  shared,
  type LaneLock,
  type LockPolicy,
} from "@/operations/lanes"
import {
  asking,
  operation,
  signedIn,
  type OperationArgs,
} from "@/operations/operation"
import { resolveUnfinishedRestoreHandler } from "@/server/app-backups.server"
import {
  createBackupRunHandler,
  requireRunTargetPermission,
  type BackupRunInput,
} from "@/server/backup-runs.server"
import { requireBackupTargetPermission } from "@/server/backup-target-access.server"
import {
  cancelBackupHandler,
  copyBackupToDestinationHandler,
  deleteBackupHandler,
  getBackupDownloadUrlHandler,
  renameBackupHandler,
  syncBackupRunsHandler,
  updateBackupExcludesHandler,
  updateBackupLimitsHandler,
  backupRestoreDestination,
  requireRestoreAuthority,
  restoreDatabaseBackupHandler,
  restoreInstanceBackupHandler,
  restoreResourceBackupHandler,
} from "@/server/backups.server"
import type {
  BackupDownloadInput,
  BackupExcludesInput,
  BackupIdInput,
  BackupLimitsInput,
  BackupRemovalInput,
  BackupRestoreInput,
  CopyBackupInput,
  RenameBackupInput,
} from "@/server/backups"

// Backups and restores as operations (docs/hearth-operations.md). Each holds
// what it backs up or restores while Hearth reserves it and hands it to the
// Relay, which runs it in its own lanes. Before any lane is taken, each
// checks the person may do it, so a refusal tells nothing to one who may
// not, and settles the destinations it reserves to, so those it holds are
// the ones it uses.

// Each destination a backup is reserved to, so it isn't changed or deleted
// meanwhile. The Relay's own storage is none.
const destinations = (
  storageIds: ReadonlyArray<string | null>
): Array<LaneLock> =>
  [...new Set(storageIds)].flatMap((id) =>
    id ? [shared(backupStorageSettingsKey(id))] : []
  )

const permitted = (
  args: Pick<OperationArgs<unknown>, "subject" | "user">,
  check: (person: AuthenticatedUser) => Promise<void>
) =>
  asking(args).pipe(
    Effect.tap(({ person }) => promiseEffect(() => check(person)))
  )

// Several things chosen together, each a backup of its own. Each is held
// as backing it up alone holds it, and the person must be allowed every
// one: a run takes all of them or none.
export const backUpTargets = operation<BackupRunInput>()({
  name: "backup.run.create",
  doing: "Backing up what was chosen",
  authorize: (args) =>
    permitted(args, async (person) => {
      for (const target of args.input.targets) {
        await requireRunTargetPermission(person, target, "backup.create")
      }
    }),
  locks: ({ input }) => [
    ...[
      ...new Set(
        input.targets.map((target) =>
          backupTargetKey(target.relayId, target)
        )
      ),
    ].map((key) => shared(key)),
    ...destinations(input.storageIds),
  ],
  run: ({ context: { person, subject }, input }) =>
    promiseEffect(() => createBackupRunHandler(person, input, subject)),
  // One target is what it backed up; of several, the first stands for them.
  audit: ({ input }) => {
    const [first] = input.targets
    return first
      ? { id: first.id, kind: first.kind, relayId: first.relayId }
      : null
  },
})

// A restore replaces the data of the resource it goes into, the backup's
// own or another of its kind, so it holds that resource whole, and the
// backup it restores, so that isn't deleted under it. Its safety backup,
// taken first and kept on the Relay, is reserved within it.
const restoreOperation = <A>(
  name: string,
  doing: string,
  handler: (
    user: AuthenticatedUser,
    data: BackupRestoreInput,
    subject: string
  ) => Promise<A>
) =>
  operation<BackupRestoreInput>()({
    name,
    doing,
    authorize: (args) =>
      asking(args).pipe(
        Effect.flatMap(({ person, subject }) =>
          Effect.gen(function* () {
            const { input } = args
            const backup = yield* getBackupCatalogRecordEffect(input.backupId)
            // The run says why one that's gone can't be restored.
            if (!backup) return { backup: null, subject, user: person }
            const destination = backupRestoreDestination(backup, input.targetId)
            const relayId = input.relayId ?? backup.relayId
            yield* promiseEffect(() =>
              requireRestoreAuthority(person, backup, destination, relayId)
            )
            return { backup, destination, relayId, subject, user: person }
          })
        )
      ),
    locks: ({ context }) =>
      context.backup
        ? restoreLocks(context.backup, context.destination, context.relayId)
        : [],
    run: ({ context, input }) =>
      promiseEffect(() => handler(context.user, input, context.subject)),
    audit: ({ context }) =>
      context.backup
        ? {
            id: context.destination.id,
            kind: context.destination.kind,
            relayId: context.relayId,
          }
        : null,
  })

export const restoreInstance = restoreOperation(
  "backup.instance.restore",
  "Restoring this game server",
  restoreInstanceBackupHandler
)
export const restoreDatabase = restoreOperation(
  "backup.database.restore",
  "Restoring this database",
  restoreDatabaseBackupHandler
)
export const restoreResource = restoreOperation(
  "backup.resource.restore",
  "Restoring this volume",
  restoreResourceBackupHandler
)

// Finishing or abandoning a restore whose swap didn't finish changes its
// target as the restore did.
export const resolveRestore = operation<{
  action: "abandon" | "finish"
  relayId: string
  taskId: string
}>()({
  name: "backup.restore.resolve",
  doing: "Finishing a restore",
  // The handler checks the person may restore what the Relay's journal
  // says the restore went into; it's held as the restore held it.
  authorize: (args) =>
    asking(args).pipe(
      Effect.flatMap(({ person, subject }) =>
        Effect.gen(function* () {
          const { input } = args
          const restore = yield* getRestoreForTaskEffect(input.taskId)
          // The run says why one it doesn't know can't be resolved.
          if (restore) {
            yield* promiseEffect(() =>
              requireRestoreAuthority(
                person,
                restore.backup,
                restore.target,
                restore.backup.relayId
              )
            )
          }
          return { restore, subject, user: person }
        })
      )
    ),
  locks: ({ context: { restore } }) =>
    restore
      ? restoreLocks(restore.backup, restore.target, restore.backup.relayId)
      : [],
  run: ({ context, input }) =>
    promiseEffect(() =>
      resolveUnfinishedRestoreHandler(context.user, input, context.subject)
    ),
  audit: ({ context: { restore }, input }) => ({
    id: restore?.target.id ?? input.taskId,
    kind: restore?.target.kind ?? "restore",
    relayId: input.relayId,
  }),
})

function restoreLocks(
  backup: BackupCatalogRecord,
  destination: BackupTarget,
  relayId: string
): Array<LaneLock> {
  return [
    exclusive(backupTargetKey(relayId, destination)),
    shared(backupKey(backup.id)),
  ]
}

// A change to one backup, holding it as `lock` says: whole to delete it, a
// part to rename or cancel it, shared to read from it, as copying and
// downloading do. Each checks the person may do it before any lane is
// taken; the run says why one that's gone can't.
const backupOperation = <
  Input extends { readonly backupId: string },
  A,
>(definition: {
  readonly name: string
  readonly doing: string | ((input: Input) => string)
  readonly action: (input: Input) => BackupAction
  readonly denied: (input: Input) => string
  readonly lock: LockPolicy
  readonly alsoLocks?: (input: Input) => Array<LaneLock>
  readonly handler: (
    user: AuthenticatedUser,
    input: Input,
    subject: string
  ) => Promise<A>
}) =>
  operation<Input>()({
    name: definition.name,
    doing: definition.doing,
    authorize: (args) =>
      asking(args).pipe(
        Effect.flatMap(({ person, subject }) =>
          Effect.gen(function* () {
            const { input } = args
            const backup = yield* getBackupCatalogRecordEffect(input.backupId)
            if (backup) {
              yield* promiseEffect(async () => {
                const grants = isPlatformAdmin(person)
                  ? []
                  : await listUserGrants(person.id)
                if (
                  !hasBackupPermission(
                    person,
                    grants,
                    backup,
                    definition.action(input)
                  )
                ) {
                  throw new PermissionDeniedError({
                    message: definition.denied(input),
                  })
                }
              })
            }
            return { relayId: backup?.relayId ?? null, subject, user: person }
          })
        )
      ),
    locks: ({ input }) => [
      lockAs(backupKey(input.backupId), definition.lock),
      ...(definition.alsoLocks?.(input) ?? []),
    ],
    run: ({ context, input }) =>
      promiseEffect(() =>
        definition.handler(context.user, input, context.subject)
      ),
    audit: ({ context, input }) => ({
      id: input.backupId,
      kind: "backup",
      relayId: context.relayId,
    }),
  })

export const cancelBackup = backupOperation({
  name: "backup.cancel",
  doing: "Cancelling this backup",
  lock: { part: "task" },
  action: () => "backup.create",
  denied: () => "You do not have permission to cancel this backup",
  handler: (user, input: BackupIdInput, subject) =>
    cancelBackupHandler(user, input, subject),
})

export const removeBackup = backupOperation({
  name: "backup.delete",
  lock: "whole",
  doing: (input: BackupRemovalInput) =>
    input.mode === "forget" ? "Removing this backup" : "Deleting this backup",
  action: (input) =>
    input.mode === "forget" ? "backup.read" : "backup.delete",
  denied: (input) => `You do not have permission to ${input.mode} this backup`,
  handler: deleteBackupHandler,
})

export const renameBackup = backupOperation({
  name: "backup.rename",
  doing: "Renaming this backup",
  lock: { part: "name" },
  action: () => "backup.create",
  denied: () => "You do not have permission to rename this backup",
  handler: (user, input: RenameBackupInput) => renameBackupHandler(user, input),
})

export const copyBackup = backupOperation({
  name: "backup.copy",
  doing: "Copying this backup",
  action: () => "backup.download",
  denied: () => "You do not have permission to copy this backup",
  lock: "shared",
  alsoLocks: (input: CopyBackupInput) => destinations([input.storageId]),
  handler: copyBackupToDestinationHandler,
})

// Signing a link, or preparing a snapshot's export to sign one for. Asking
// how an export is coming along is a read (getBackupExportState).
export const downloadBackup = backupOperation({
  name: "backup.download",
  doing: "Preparing a download of this backup",
  action: () => "backup.download",
  denied: () => "You do not have permission to download this backup",
  lock: "shared",
  handler: (user, input: BackupDownloadInput, subject) =>
    getBackupDownloadUrlHandler(user, input, subject),
})

// What a target's backups keep and leave out, and where they go.
const backupPolicyLock = (
  relayId: string,
  target: { id: string; kind: BackupTarget["kind"] }
) => exclusive(partKey(backupTargetKey(relayId, target), "backup-policy"))

// Who may change a target's backup settings: an administrator the
// platform's, and whoever may back up any other.
export const backupSettingsPerson = (
  user: AuthenticatedUser | null,
  input: { relayId: string; target: BackupTarget }
) =>
  signedIn(user).pipe(
    Effect.tap((person) =>
      input.target.kind === "platform"
        ? isPlatformAdmin(person)
          ? Effect.void
          : Effect.fail(
              new Error("Platform backup settings require administrator access")
            )
        : promiseEffect(() =>
            requireBackupTargetPermission(
              person,
              input.relayId,
              input.target,
              "backup.create"
            )
          )
    )
  )

const policyAudit = (input: { relayId: string; target: BackupTarget }) => ({
  id: input.target.kind === "platform" ? kilnInstallationId() : input.target.id,
  kind: input.target.kind,
  relayId: input.relayId,
})

export const changeBackupLimits = operation<BackupLimitsInput>()({
  name: "backup.policy.limits",
  doing: "Changing these backup settings",
  authorize: ({ input, user }) => backupSettingsPerson(user, input),
  locks: ({ input }) => [backupPolicyLock(input.relayId, input.target)],
  run: ({ context: user, input }) =>
    promiseEffect(() => updateBackupLimitsHandler(user, input)),
  audit: ({ input }) => policyAudit(input),
})

export const changeBackupExcludes = operation<BackupExcludesInput>()({
  name: "backup.policy.excludes",
  doing: "Changing these backup settings",
  authorize: ({ input, user }) => backupSettingsPerson(user, input),
  locks: ({ input }) => [backupPolicyLock(input.relayId, input.target)],
  run: ({ context: user, input }) =>
    promiseEffect(() => updateBackupExcludesHandler(user, input)),
  audit: ({ input }) => policyAudit(input),
})

// Catalogs what the Relays report and sends them tasks they haven't taken.
// It takes no lanes: each task it sends was already admitted when it was
// reserved, and the catalog follows what the Relays did.
export const syncBackups = operation<void>()({
  name: "backup.sync",
  doing: "Syncing backups",
  authorize: (args) => asking(args),
  locks: () => [],
  run: ({ context: { person, subject } }) =>
    promiseEffect(() => syncBackupRunsHandler(person, subject)),
})
