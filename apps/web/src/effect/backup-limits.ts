import { Effect } from "effect"
import type { RowDataPacket } from "mysql2/promise"
import type { BackupTargetKind } from "@workspace/contracts"
import { Database, type DatabaseTransaction } from "@/effect/database"
import {
  emptyLimits,
  type BackupLimits,
  type TagPolicy,
} from "@/lib/backup-limits"
import { databaseTable as t } from "@/lib/database-config"

export interface LimitRow extends RowDataPacket {
  admin_quantity_limit: number | null
  admin_retention_days: number | null
  admin_size_limit_bytes: number | string | null
  quantity_limit: number | null
  retention_days: number | null
  size_limit_bytes: number | string | null
}
export interface TagLimitRow extends LimitRow {
  minimum_days: number | null
  tag_id: string
}

export function limits(row?: LimitRow): BackupLimits {
  return {
    quantityLimit: row?.quantity_limit ?? null,
    retentionDays: row?.retention_days ?? null,
    sizeLimitBytes: nullableDatabaseNumber(
      row?.size_limit_bytes ?? null,
      "backup size limit"
    ),
    adminQuantityLimit: row?.admin_quantity_limit ?? null,
    adminRetentionDays: row?.admin_retention_days ?? null,
    adminSizeLimitBytes: nullableDatabaseNumber(
      row?.admin_size_limit_bytes ?? null,
      "admin backup size limit"
    ),
  }
}

function combine(a: number | null, b: number | null, choose: typeof Math.min) {
  return a === null ? b : b === null ? a : choose(a, b)
}

// A blank tag field makes no choice. Defaults take the largest specified
// value per field. A ceiling from any scope always bounds that choice.
export function mergeTags(tags: TagPolicy, row: TagLimitRow): TagPolicy {
  const next = limits(row)
  return {
    quantityLimit: combine(tags.quantityLimit, next.quantityLimit, Math.max),
    retentionDays: combine(tags.retentionDays, next.retentionDays, Math.max),
    sizeLimitBytes: combine(tags.sizeLimitBytes, next.sizeLimitBytes, Math.max),
    adminQuantityLimit: combine(
      tags.adminQuantityLimit,
      next.adminQuantityLimit,
      Math.min
    ),
    adminRetentionDays: combine(
      tags.adminRetentionDays,
      next.adminRetentionDays,
      Math.min
    ),
    adminSizeLimitBytes: combine(
      tags.adminSizeLimitBytes,
      next.adminSizeLimitBytes,
      Math.min
    ),
    minimumDays: combine(tags.minimumDays, row.minimum_days, Math.max),
  }
}

export function resolveLimits(policy: BackupLimits, tags: TagPolicy) {
  return {
    quantityLimit: policy.quantityLimit ?? tags.quantityLimit,
    retentionDays: policy.retentionDays ?? tags.retentionDays,
    sizeLimitBytes: policy.sizeLimitBytes ?? tags.sizeLimitBytes,
    adminQuantityLimit: combine(
      policy.adminQuantityLimit,
      tags.adminQuantityLimit,
      Math.min
    ),
    adminRetentionDays: combine(
      policy.adminRetentionDays,
      tags.adminRetentionDays,
      Math.min
    ),
    adminSizeLimitBytes: combine(
      policy.adminSizeLimitBytes,
      tags.adminSizeLimitBytes,
      Math.min
    ),
  }
}

export const targetTagLimits = Effect.fnUntraced(function* (
  kind: BackupTargetKind,
  id: string,
  tx?: DatabaseTransaction
) {
  const empty: TagPolicy = { ...emptyLimits, minimumDays: null }
  if (kind !== "instance" && kind !== "database") return empty
  const sql = `SELECT r.* FROM ${t("tag_member")} m
    JOIN ${t("backup_tag_retention")} r ON r.tag_id=m.tag_id WHERE m.subject_id=?`
  const rows = tx
    ? yield* tx.queryRows<TagLimitRow>(sql + " LOCK IN SHARE MODE", [id])
    : yield* (yield* Database).queryRows<TagLimitRow>(
        "backup_target_tags",
        sql,
        [id]
      )
  return rows.reduce(mergeTags, empty)
})

export function admissionLimits(policy: BackupLimits, finalDelete = false) {
  return {
    quantityLimit: combine(
      finalDelete ? null : policy.quantityLimit,
      policy.adminQuantityLimit,
      Math.min
    ),
    sizeLimit: combine(
      finalDelete ? null : policy.sizeLimitBytes,
      policy.adminSizeLimitBytes,
      Math.min
    ),
  }
}

export function nullableDatabaseNumber(
  value: number | string | null,
  label: string
): number | null {
  return value === null ? null : safeDatabaseNumber(value, label)
}

export function safeDatabaseNumber(
  value: number | string,
  label: string
): number {
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`${label} is outside the supported integer range`)
  }
  return parsed
}
