import { z } from "zod"

// What a backup is of, which Hearth's browser code reads on every page
// without the rest of backups.ts.

// `volume` is a volume Kiln manages, named by its ID. An App is no target:
// it is backed up as the volumes it uses.
export const backupTargetKindSchema = z.enum([
  "instance",
  "database",
  "platform",
  "volume",
])

export const backupTargetSchema = z
  .object({
    // Long enough for an App's Compose volume, `<App ID>/<key>`.
    id: z.string().min(1).max(200),
    kind: backupTargetKindSchema,
  })
  .strict()

export type BackupTarget = z.infer<typeof backupTargetSchema>
export type BackupTargetKind = z.infer<typeof backupTargetKindSchema>
