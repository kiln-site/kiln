
import { createServerFn } from "@tanstack/react-start"
import { Effect } from "effect"
import { z } from "zod"

import {
  resticS3BucketSchema,
  resticS3RegionSchema,
  instanceIdSchema,
} from "@workspace/contracts"

import {
  deleteBackupStorageEffect,
  listBackupStorageEffect,
  loadBackupStorageEffect,
  loadBackupStorageCredentialEffect,
  saveBackupStorageEffect,
  type BackupStorageRecord,
} from "@/backups/destinations/s3"
import { backupStoragePassword } from "@/effect/backup-passwords"
import { ensuringPromise, promiseEffect } from "@/effect/promise"
import { runAppEffect } from "@/effect/runtime"
import { hasPlatformPermission } from "@/lib/access-control"
import { publishBackupStorageChange } from "@/lib/backup-realtime.server"
import {
  normalizeObjectPrefix,
  normalizeS3Endpoint,
  verifyS3BackupCredential,
  type S3BackupCredential,
} from "@/backups/destinations/s3"
import { reserveInstanceId } from "@/lib/instance-ids.server"
import { backupStorageKey, backupStorageSettingsKey } from "@/lib/backup-lanes"
import { exclusive } from "@/operations/lanes"
import {
  operation,
  runOperationPromise,
  signedIn,
} from "@/operations/operation"
import { requireEligibleResourceUser } from "@/server/auth"

const backupStorageIdSchema = instanceIdSchema
export const backupStorageInputSchema = z.strictObject({
  accessKeyId: z.string().trim().min(1).max(512).optional(),
  allowPrivateNetwork: z.boolean().default(false),
  bucket: z.string().trim().pipe(resticS3BucketSchema),
  enabled: z.boolean().default(true),
  endpoint: z.string().trim().min(1).max(2_048),
  forcePathStyle: z.boolean().default(false),
  id: backupStorageIdSchema.optional(),
  name: z.string().trim().min(1).max(120),
  objectPrefix: z.string().max(512).default(""),
  platform: z.boolean().default(false),
  region: z.string().trim().pipe(resticS3RegionSchema),
  secretAccessKey: z.string().min(1).max(2_048).optional(),
})

export const getBackupStorage = createServerFn({ method: "GET" }).handler(
  async () => {
    const [{ setResponseHeader }, user] = await Promise.all([
      import("@tanstack/react-start/server"),
      requireEligibleResourceUser(),
    ])
    setResponseHeader("Cache-Control", "no-store")
    const storage = await runAppEffect(
      "backupStorage.listVisible",
      listBackupStorageEffect()
    )
    return visibleBackupStorage(
      storage,
      user.id,
      hasPlatformPermission(user, "platform.backups.manage-storage")
    )
  }
)

const saveDestination = operation<z.infer<typeof backupStorageInputSchema>>()({
  name: "backupStorage.save",
  doing: "Changing this backup destination",
  authorize: ({ input: data, user }) =>
    signedIn(user).pipe(
      Effect.flatMap((person) =>
        promiseEffect(async () => {
          if (
            (data.platform || data.allowPrivateNetwork) &&
            !hasPlatformPermission(person, "platform.backups.manage-storage")
          ) {
            throw new Error(
              "Platform and private-network backup destinations require administrator access"
            )
          }
          const existing = data.id
            ? await runAppEffect(
                "backupStorage.loadExisting",
                loadBackupStorageEffect(data.id)
              )
            : null
          if (data.id && !existing) {
            throw new Error("Backup destination not found")
          }
          if (
            existing &&
            existing.ownerUserId !== person.id &&
            !hasPlatformPermission(person, "platform.backups.manage-storage")
          ) {
            throw new Error("You cannot update this backup destination")
          }
          const ownerUserId = data.platform ? null : person.id
          if (existing && existing.ownerUserId !== ownerUserId) {
            throw new Error("Backup destination ownership cannot be changed")
          }
          // A new one takes its ID from the instance directory, as an
          // instance does, so it is never an instance's or another's.
          return {
            existing,
            id: data.id ?? (await reserveInstanceId("destination")),
            ownerUserId,
          }
        })
      )
    ),
  locks: ({ context }) => [exclusive(backupStorageSettingsKey(context.id))],
  run: ({ context: { existing, id, ownerUserId }, input: data }) =>
    promiseEffect(async () => {
      if (
        (data.accessKeyId === undefined) !==
        (data.secretAccessKey === undefined)
      ) {
        throw new Error("Both S3 credential fields must be provided together")
      }
      const existingCredential =
        existing && data.accessKeyId === undefined
          ? await runAppEffect(
              "backupStorage.loadExistingCredential",
              loadBackupStorageCredentialEffect(existing.id)
            )
          : null
      const accessKeyId = data.accessKeyId ?? existingCredential?.accessKeyId
      const secretAccessKey =
        data.secretAccessKey ?? existingCredential?.secretAccessKey
      if (!accessKeyId || !secretAccessKey) {
        throw new Error("S3 credentials are required")
      }
      const credential = {
        accessKeyId,
        allowPrivateNetwork: data.allowPrivateNetwork,
        bucket: data.bucket,
        endpoint: normalizeS3Endpoint(data.endpoint),
        forcePathStyle: data.forcePathStyle,
        objectPrefix: normalizeObjectPrefix(data.objectPrefix),
        region: data.region,
        secretAccessKey,
      } satisfies S3BackupCredential
      await runAppEffect(
        "backupStorage.verify",
        verifyS3BackupCredential(credential)
      )
      await runAppEffect(
        "backupStorage.save",
        saveBackupStorageEffect({
          ...credential,
          enabled: data.enabled,
          id,
          name: data.name,
          ownerUserId,
        })
      )
      publishBackupStorageChange(ownerUserId)
      // Schedules carry its credentials and whether it may be used; saving
      // marked them owed.
      await deliverSchedules()
      return { id, verified: true }
    }),
  audit: ({ context }) => ({ id: context.id, kind: "backup-storage" }),
})

export const saveBackupStorage = createServerFn({ method: "POST" })
  .validator(backupStorageInputSchema)
  .handler(async ({ data }) =>
    runOperationPromise(saveDestination, data, {
      user: await requireEligibleResourceUser(),
    })
  )

/**
 * A destination's backup password, for whoever owns its bucket: the person
 * who added it, or for Kiln's own, those who manage them.
 */
const revealPassword = operation<{ id: string }>()({
  name: "backupStorage.revealPassword",
  doing: "Showing this destination's backup password",
  authorize: ({ input, user }) =>
    signedIn(user).pipe(
      Effect.flatMap((person) =>
        promiseEffect(async () => {
          const existing = await runAppEffect(
            "backupStorage.loadForPassword",
            loadBackupStorageEffect(input.id)
          )
          if (
            !existing ||
            !ownsBackupPassword(
              existing,
              person.id,
              hasPlatformPermission(person, "platform.backups.manage-storage")
            )
          ) {
            throw new Error(
              "Only its owner can see a destination's backup password"
            )
          }
        })
      )
    ),
  locks: ({ input }) => [exclusive(backupStorageSettingsKey(input.id))],
  run: ({ input }) =>
    Effect.gen(function* () {
      const password = yield* backupStoragePassword(input.id)
      if (password === null) {
        return yield* Effect.fail(new Error("Backup destination not found"))
      }
      return { password }
    }),
  // Records who asked, never what was shown.
  audit: ({ input }) => ({ id: input.id, kind: "backup-storage" }),
})

// POST: what it answers is kept out of caches and URLs.
export const revealBackupPassword = createServerFn({ method: "POST" })
  .validator(z.strictObject({ id: backupStorageIdSchema }))
  .handler(async ({ data }) =>
    runOperationPromise(revealPassword, data, {
      user: await requireEligibleResourceUser(),
    })
  )

const deleteDestination = operation<{ id: string }>()({
  name: "backupStorage.delete",
  doing: "Changing this backup destination",
  authorize: ({ input, user }) =>
    signedIn(user).pipe(
      Effect.flatMap((person) =>
        promiseEffect(async () => {
          const existing = await runAppEffect(
            "backupStorage.loadForDelete",
            loadBackupStorageEffect(input.id)
          )
          if (
            existing &&
            existing.ownerUserId !== person.id &&
            !hasPlatformPermission(person, "platform.backups.manage-storage")
          ) {
            throw new Error("You cannot delete this backup destination")
          }
          return existing
        })
      )
    ),
  locks: ({ input }) => [exclusive(backupStorageKey(input.id))],
  run: ({ context: existing, input }) =>
    promiseEffect(async () => {
      if (!existing) return { deleted: true }
      // Marking it deleted marks the schedules backing up to it owed; they're
      // sent whether or not purging it then succeeds.
      await ensuringPromise(
        () =>
          runAppEffect(
            "backupStorage.delete",
            deleteBackupStorageEffect(input.id)
          ),
        () => void deliverSchedules()
      )
      publishBackupStorageChange(existing.ownerUserId)
      return { deleted: true }
    }),
  audit: ({ input }) => ({ id: input.id, kind: "backup-storage" }),
})

export const deleteBackupStorage = createServerFn({ method: "POST" })
  .validator(z.strictObject({ id: backupStorageIdSchema }))
  .handler(async ({ data }) =>
    runOperationPromise(deleteDestination, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export function visibleBackupStorage(
  storage: ReadonlyArray<BackupStorageRecord>,
  userId: string,
  canManagePlatformStorage: boolean
): Array<BackupStorageRecord> {
  if (canManagePlatformStorage) return [...storage]
  return storage.filter((record) => canUseStorage(record, userId))
}

/** Managing a person's destination isn't owning what opens its backups. */
export function ownsBackupPassword(
  storage: Pick<BackupStorageRecord, "ownerUserId">,
  userId: string,
  canManagePlatformStorage: boolean
): boolean {
  return storage.ownerUserId === null
    ? canManagePlatformStorage
    : storage.ownerUserId === userId
}

function canUseStorage(
  storage: Pick<BackupStorageRecord, "ownerUserId">,
  userId: string
): boolean {
  return storage.ownerUserId === null || storage.ownerUserId === userId
}

async function deliverSchedules() {
  const { deliverPendingSchedules } =
    await import("@/server/schedule-deployment.server")
  deliverPendingSchedules()
}
