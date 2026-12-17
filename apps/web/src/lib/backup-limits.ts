import { z } from "zod"

export const backupLimitFields = {
  quantityLimit: z.number().int().nonnegative().max(1_000_000).nullable(),
  retentionDays: z.number().int().positive().max(36_500).nullable(),
  sizeLimitBytes: z
    .number()
    .int()
    .positive()
    .max(Number.MAX_SAFE_INTEGER)
    .nullable(),
}

export const tagPolicySchema = z.strictObject({
  ...backupLimitFields,
  quantityLimit: z.number().int().positive().max(1_000_000).nullable(),
  adminQuantityLimit: backupLimitFields.quantityLimit,
  adminRetentionDays: backupLimitFields.retentionDays,
  adminSizeLimitBytes: backupLimitFields.sizeLimitBytes,
})

export type BackupLimits = z.infer<typeof tagPolicySchema>
export type TagPolicy = BackupLimits & { minimumDays: number | null }

export const emptyLimits: BackupLimits = {
  quantityLimit: null,
  retentionDays: null,
  sizeLimitBytes: null,
  adminQuantityLimit: null,
  adminRetentionDays: null,
  adminSizeLimitBytes: null,
}
