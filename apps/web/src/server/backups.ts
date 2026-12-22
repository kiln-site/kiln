import { createServerFn } from "@tanstack/react-start"
import { getRequest } from "@tanstack/react-start/server"
import { z } from "zod"

import {
  appIdSchema,
  backupConsistencySchema,
  backupDownloadFormatSchema,
  backupTargetSchema,
  relayIdSchema,
  instanceIdSchema,
} from "@workspace/contracts"

import { backupLimitFields } from "@/lib/backup-limits"
import {
  backupRunsQuerySchema,
  type BackupRun,
  type BackupRunsPage,
} from "@/lib/backup-runs"
import { runOperationPromise } from "@/operations/operation"
import { requireEligibleResourceUser } from "@/server/auth"
import {
  backUpTargets,
  cancelBackup as cancelBackupOperation,
  changeBackupExcludes,
  changeBackupLimits,
  copyBackup,
  downloadBackup,
  removeBackup,
  renameBackup as renameBackupOperation,
  resolveRestore,
  restoreDatabase,
  restoreInstance,
  restoreResource,
  syncBackups,
} from "@/server/backup-operations.server"
import type { RunningBackup } from "@/server/backup-runs.server"
import {
  getBackupExportStateHandler,
  getBackupPolicyHandler,
  getBackupUsageHandler,
  getBackupRunForQueryHandler,
  getBackupRunsPageHandler,
} from "@/server/backups.server"

const appBackupsInputSchema = z.strictObject({
  appId: appIdSchema,
  relayId: relayIdSchema,
})

// Several things chosen together: each a backup of its own, as one run.
const backupRunInputSchema = z.strictObject({
  // For the volumes among them.
  consistency: backupConsistencySchema.default("live"),
  // For those among them that can be incremental.
  mode: z.enum(["full", "incremental"]).optional(),
  name: z.string().trim().min(1).max(120),
  storageIds: z.array(instanceIdSchema.nullable()).min(1).max(16),
  targets: z
    .array(
      z.strictObject({
        id: z.string().min(1).max(120),
        kind: z.enum(["database", "instance", "platform", "volume"]),
        relayId: relayIdSchema,
      })
    )
    .min(1)
    .max(64)
    .refine(
      (targets) =>
        new Set(
          targets.map(({ id, kind, relayId }) =>
            // Kiln's own is one target on a Relay, whatever it is called.
            [relayId, kind, kind === "platform" ? "" : id].join("\u0000")
          )
        ).size === targets.length,
      { message: "Choose each target once" }
    ),
})

const resolveRestoreInputSchema = z.strictObject({
  action: z.enum(["abandon", "finish"]),
  relayId: relayIdSchema,
  taskId: z.uuid(),
})

const backupIdInputSchema = z.strictObject({ backupId: z.uuid() })
const backupRunForQuerySchema = backupRunsQuerySchema.extend({
  backupId: z.uuid(),
})

const backupRemovalInputSchema = z.strictObject({
  backupId: z.uuid(),
  mode: z.enum(["delete", "forget"]),
})

const renameBackupInputSchema = z.strictObject({
  backupId: z.uuid(),
  name: z.string().trim().min(1).max(120),
})

const copyBackupInputSchema = z.strictObject({
  backupId: z.uuid(),
  storageId: instanceIdSchema,
})

const backupDownloadInputSchema = z.strictObject({
  // Asked again once a snapshot's export was seen ready: its link takes
  // whatever time the export has left, rather than needing a fresh one.
  afterExport: z.boolean().default(false),
  artifactId: z.uuid().optional(),
  backupId: z.uuid(),
  // An incremental backup's; left out, its target's usual one.
  format: backupDownloadFormatSchema.optional(),
  expiresInSeconds: z
    .number()
    .int()
    .min(60)
    .max(7 * 24 * 60 * 60)
    .default(300),
  preview: z.boolean().default(true),
})

const backupRestoreInputSchema = z.strictObject({
  backupId: z.uuid(),
  // Another Relay, for a backup kept in a bucket; omitted, its own.
  relayId: relayIdSchema.optional(),
  safetyBackup: z.boolean().default(true),
  // Another resource of the backup's kind to restore into, as when its own
  // is gone; omitted, the backup's own.
  targetId: backupTargetSchema.shape.id.optional(),
})

// A target's retention: the most backups it keeps, the most space they take,
// and the longest it keeps them; null keeps without that limit. Only a
// platform administrator's ceiling can be none at all, which turns backups
// off for the target.
const backupLimitsInputSchema = z
  .strictObject({
    ...backupLimitFields,
    relayId: relayIdSchema,
    scope: z.enum(["platform", "user"]),
    target: backupTargetSchema,
  })
  .refine((input) => input.scope === "platform" || input.quantityLimit !== 0, {
    message: "Keep at least one backup",
    path: ["quantityLimit"],
  })

const backupExcludesInputSchema = z.strictObject({
  exclude: z.array(z.string().trim().min(1).max(1_024)).max(1_000),
  relayId: relayIdSchema,
  target: backupTargetSchema,
})

const backupPolicyInputSchema = z.strictObject({
  relayId: relayIdSchema,
  target: backupTargetSchema,
})

const backupExportStateInputSchema = backupIdInputSchema.extend({
  format: backupDownloadFormatSchema,
})

export type BackupRunRequest = z.input<typeof backupRunInputSchema>
export type BackupExportStateInput = z.infer<
  typeof backupExportStateInputSchema
>
export type BackupIdInput = z.infer<typeof backupIdInputSchema>
export type BackupRunForQueryInput = z.infer<typeof backupRunForQuerySchema>
export type BackupRemovalInput = z.infer<typeof backupRemovalInputSchema>
export type RenameBackupInput = z.infer<typeof renameBackupInputSchema>
export type CopyBackupInput = z.infer<typeof copyBackupInputSchema>
export type BackupDownloadInput = z.infer<typeof backupDownloadInputSchema>
export type BackupRestoreInput = z.infer<typeof backupRestoreInputSchema>
export type BackupLimitsInput = z.infer<typeof backupLimitsInputSchema>
export type BackupExcludesInput = z.infer<typeof backupExcludesInputSchema>
export type BackupPolicyInput = z.infer<typeof backupPolicyInputSchema>

// Each server function authenticates, then hands the user to its handler in
// ./backups.server.

// An App's backup settings: the volumes its Compose project
// owns, each with its newest backup, and what it mounts that isn't covered.
export const getAppBackups = createServerFn({ method: "GET" })
  .validator(appBackupsInputSchema)
  .handler(async ({ data }) => {
    const user = await requireEligibleResourceUser()
    const { getAppBackupsHandler } = await import("@/server/app-backups.server")
    return getAppBackupsHandler(user, data)
  })

// Backs up everything chosen as one run, each a backup of its own.
export const createBackupRun = createServerFn({ method: "POST" })
  .validator(backupRunInputSchema)
  .handler(async ({ data }) =>
    runOperationPromise(backUpTargets, data, {
      user: await requireEligibleResourceUser(),
    })
  )

// What of a run is being backed up already, to ask before it's backed up
// again. A read, posted because a run's targets can outgrow a URL.
export const getRunningBackups = createServerFn({ method: "POST" })
  .validator(backupRunInputSchema)
  .handler(async ({ data }): Promise<Array<RunningBackup>> => {
    const user = await requireEligibleResourceUser()
    const { getRunningBackupsHandler } =
      await import("@/server/backup-runs.server")
    return getRunningBackupsHandler(user, data)
  })

// Restores whose swap didn't finish, which fence their targets.
export const getUnfinishedRestores = createServerFn({ method: "GET" }).handler(
  async () => {
    const user = await requireEligibleResourceUser()
    const { listUnfinishedRestoresHandler } =
      await import("@/server/app-backups.server")
    return listUnfinishedRestoresHandler(user)
  }
)

export const resolveUnfinishedRestore = createServerFn({ method: "POST" })
  .validator(resolveRestoreInputSchema)
  .handler(async ({ data }) =>
    runOperationPromise(resolveRestore, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export const getBackupRunsPage = createServerFn({ method: "GET" })
  .validator(backupRunsQuerySchema)
  .handler(async ({ data }): Promise<BackupRunsPage> => {
    const signal = getRequest().signal
    const user = await requireEligibleResourceUser()
    return getBackupRunsPageHandler(user, data, signal)
  })

export const getBackupRunForQuery = createServerFn({ method: "GET" })
  .validator(backupRunForQuerySchema)
  .handler(async ({ data }): Promise<BackupRun | null> => {
    const signal = getRequest().signal
    const user = await requireEligibleResourceUser()
    return getBackupRunForQueryHandler(user, data, signal)
  })

export const syncBackupRuns = createServerFn({ method: "POST" }).handler(
  async () =>
    runOperationPromise(syncBackups, undefined, {
      user: await requireEligibleResourceUser(),
    })
)

export const getBackupPolicy = createServerFn({ method: "GET" })
  .validator(backupPolicyInputSchema)
  .handler(async ({ data }) =>
    getBackupPolicyHandler(await requireEligibleResourceUser(), data)
  )

export const getBackupUsage = createServerFn({ method: "GET" })
  .validator(backupPolicyInputSchema)
  .handler(async ({ data }) =>
    getBackupUsageHandler(await requireEligibleResourceUser(), data)
  )

export const cancelBackup = createServerFn({ method: "POST" })
  .validator(backupIdInputSchema)
  .handler(async ({ data }) =>
    runOperationPromise(cancelBackupOperation, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export const deleteBackup = createServerFn({ method: "POST" })
  .validator(backupRemovalInputSchema)
  .handler(async ({ data }) =>
    runOperationPromise(removeBackup, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export const renameBackup = createServerFn({ method: "POST" })
  .validator(renameBackupInputSchema)
  .handler(async ({ data }) =>
    runOperationPromise(renameBackupOperation, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export const copyBackupToDestination = createServerFn({ method: "POST" })
  .validator(copyBackupInputSchema)
  .handler(async ({ data }) =>
    runOperationPromise(copyBackup, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export const getBackupDownloadUrl = createServerFn({ method: "POST" })
  .validator(backupDownloadInputSchema)
  .handler(async ({ data }) => {
    const { setResponseHeader } = await import("@tanstack/react-start/server")
    setResponseHeader("Cache-Control", "no-store")
    return runOperationPromise(downloadBackup, data, {
      user: await requireEligibleResourceUser(),
    })
  })

// How a snapshot's export for download is coming along, polled while it's
// prepared; downloading it once ready is getBackupDownloadUrl again.
export const getBackupExportState = createServerFn({ method: "GET" })
  .validator(backupExportStateInputSchema)
  .handler(async ({ data }) =>
    getBackupExportStateHandler(await requireEligibleResourceUser(), data)
  )

export const restoreInstanceBackup = createServerFn({ method: "POST" })
  .validator(backupRestoreInputSchema)
  .handler(async ({ data }) =>
    runOperationPromise(restoreInstance, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export const restoreDatabaseBackup = createServerFn({ method: "POST" })
  .validator(backupRestoreInputSchema)
  .handler(async ({ data }) =>
    runOperationPromise(restoreDatabase, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export const restoreResourceBackup = createServerFn({ method: "POST" })
  .validator(backupRestoreInputSchema)
  .handler(async ({ data }) =>
    runOperationPromise(restoreResource, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export const updateBackupLimits = createServerFn({ method: "POST" })
  .validator(backupLimitsInputSchema)
  .handler(async ({ data }) =>
    runOperationPromise(changeBackupLimits, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export const updateBackupExcludes = createServerFn({ method: "POST" })
  .validator(backupExcludesInputSchema)
  .handler(async ({ data }) =>
    runOperationPromise(changeBackupExcludes, data, {
      user: await requireEligibleResourceUser(),
    })
  )
