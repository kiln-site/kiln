import {
  backupTargetKindSchema,
  backupTargetSchema,
  type BackupTargetKind,
} from "@workspace/contracts/backup-targets"
import { appIdSchema, relayIdSchema } from "@workspace/contracts/instance-id"
import { z } from "zod"

import type { CursorPage } from "@/lib/cursor-page"

export const backupRunSorts = ["name", "target", "size", "createdAt"] as const
export const backupRunsSearchMaxLength = 200
/** More changed backups than this are read with their whole list. */
export const targetedBackupChangeLimit = 10
export type BackupRunSort = (typeof backupRunSorts)[number]
export type BackupRunSortDirection = "asc" | "desc"
export type BackupRunStatus = "active" | "available" | "failed"

const backupRunTargetKindSchema = backupTargetKindSchema

/** One backup target, or every target of a kind, including future ones. */
export const backupRunScopeSchema = z.union([
  z.strictObject({
    kind: backupRunTargetKindSchema,
    relayId: relayIdSchema,
    targetId: backupTargetSchema.shape.id,
  }),
  z.strictObject({ kind: backupRunTargetKindSchema }),
])

/** What one App owns or uses: its own volumes and Kiln volumes. */
export const backupRunAppSchema = z.strictObject({
  appId: appIdSchema,
  relayId: relayIdSchema,
})

export const backupRunsQuerySchema = z.strictObject({
  app: backupRunAppSchema.nullable().optional(),
  cursor: z.string().min(1).max(2_048).nullable().optional(),
  direction: z.enum(["asc", "desc"]).default("desc"),
  scope: backupRunScopeSchema.nullable().optional(),
  search: z.string().trim().max(backupRunsSearchMaxLength).default(""),
  sort: z.enum(backupRunSorts).default("createdAt"),
  status: z.enum(["active", "available", "failed"]).nullable().optional(),
})

export type BackupRunsQuery = z.infer<typeof backupRunsQuerySchema>
export type BackupRunScope = z.infer<typeof backupRunScopeSchema>

export interface BackupRunOrderKey {
  id: string
  value: number | string | null
}

export interface BackupRunArtifact {
  bytes: number | null
  /** Uploaded by its Relay, and waiting for Hearth to see it in the bucket. */
  checking: boolean
  checksumSha256: string | null
  error: string | null
  /** Why this copy failed, when the Relay could tell; see `backupFailureCodes`. */
  errorCode: string | null
  filename: string | null
  id: string
  status: "available" | "deleted" | "deleting" | "failed" | "queued" | "running"
  storageId: string | null
}

export interface BackupRun {
  tagIds: string[]
  artifacts: Array<BackupRunArtifact>
  artifactKind:
    | "archive"
    | "database_dump"
    | "platform_bundle"
    | "restic_snapshot"
    | "tar_archive"
  backupMode: "full" | "incremental"
  /** The backups started with it, as an App's volumes are. */
  batchId: string | null
  bytes: number | null
  checksumSha256: string | null
  completedAt: string | null
  /** A volume: taken live, or with what uses it stopped. */
  consistency: "live" | "stopped" | null
  createdAt: string
  filename: string | null
  id: string
  name: string
  orderKey: BackupRunOrderKey
  reason: "final_delete" | "manual" | "pre_restore" | "scheduled"
  relayId: string
  relayPresent: boolean
  resticSnapshotId: string | null
  /**
   * What `reason` leaves out: the schedule that took it, or the person who
   * asked for it. Null when neither is known, as for a schedule's backup
   * from before Kiln kept which.
   */
  startedBy: string | null
  status: "available" | "deleted" | "deleting" | "failed" | "queued" | "running"
  storageId: string | null
  targetId: string
  targetKind: BackupTargetKind
  taskBytesCompleted: number
  taskBytesTotal: number | null
  taskCurrentArtifactId: string | null
  taskCurrentPath: string | null
  taskError: string | null
  /** Why the task failed, when the Relay could tell; see `backupFailureCodes`. */
  taskErrorCode: string | null
  taskId: string
  taskKind: "create" | "delete" | "export" | "restore"
  taskPhase:
    | "preparing"
    | "collecting"
    | "archiving"
    | "dumping"
    | "uploading"
    | "finalizing"
    | null
  taskStartedAt: string | null
  taskStatus: "cancelled" | "failed" | "queued" | "running" | "succeeded"
  taskUpdatedAt: string
  warnings: Array<string>
}

export type BackupRunsPage = CursorPage<BackupRun>

export function normalizeBackupRunsQuery(input: BackupRunsQuery) {
  return {
    app: input.app ?? null,
    cursor: input.cursor ?? null,
    direction: input.direction,
    scope: input.scope ?? null,
    search: input.search.trim().toLowerCase(),
    sort: input.sort,
    status: input.status ?? null,
  }
}

export function backupRunsQueryFingerprint(
  input: Omit<ReturnType<typeof normalizeBackupRunsQuery>, "cursor">
): string {
  return JSON.stringify({
    app: input.app,
    direction: input.direction,
    scope: input.scope,
    search: input.search,
    sort: input.sort,
    status: input.status,
    version: 1,
  })
}

export function backupRunsQueryKey(
  query: Omit<ReturnType<typeof normalizeBackupRunsQuery>, "cursor">
) {
  return ["backups", "runs", query] as const
}

export function backupRunsInputFromQueryKey(
  queryKey: ReadonlyArray<unknown>
): BackupRunsQuery | null {
  if (
    queryKey[0] !== "backups" ||
    queryKey[1] !== "runs" ||
    typeof queryKey[2] !== "object" ||
    queryKey[2] === null
  ) {
    return null
  }
  return { ...(queryKey[2] as Omit<BackupRunsQuery, "cursor">), cursor: null }
}

export function backupRunScopesEqual(
  left: BackupRunScope | null | undefined,
  right: BackupRunScope | null | undefined
): boolean {
  if (!left || !right) return left == null && right == null
  return (
    left.kind === right.kind &&
    ("relayId" in left ? left.relayId : null) ===
      ("relayId" in right ? right.relayId : null) &&
    ("targetId" in left ? left.targetId : null) ===
      ("targetId" in right ? right.targetId : null)
  )
}
