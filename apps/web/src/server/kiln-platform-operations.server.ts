import type { RelayPlatformActionInput } from "@workspace/contracts"
import { Effect, Redacted } from "effect"

import { prepareFullBackupRestoreSource } from "@/backups/destinations"
import { getBackupCatalogRecordEffect } from "@/effect/backups"
import { promiseEffect } from "@/effect/promise"
import { isPlatformAdmin } from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { exclusive, hearthKey, shared } from "@/operations/lanes"
import {
  operation,
  runOperationPromise,
  signedIn,
} from "@/operations/operation"
import { requireEligibleResourceUser } from "@/server/auth"
import { databaseRpc, platformRelay } from "@/server/platform-access.server"

// Changes to Kiln's own services and database, as operations
// (docs/hearth-operations.md). An edit to Hearth's database holds Hearth
// shared; what replaces or restarts it holds Hearth whole, so it waits for
// none of them, nor for an update or a platform backup.

const platformAdministrator = (user: AuthenticatedUser | null) =>
  signedIn(user).pipe(
    Effect.filterOrFail(
      isPlatformAdmin,
      () =>
        new Error("Only a platform administrator can manage Kiln's services")
    )
  )

const signedInPerson = async () => ({
  user: await requireEligibleResourceUser(),
})

type KilnDatabaseWrite = {
  readonly payload: { readonly readOnly?: boolean; readonly request: unknown }
  readonly relayId: string
}

const writeKilnDatabase = operation<KilnDatabaseWrite>()({
  name: "kilnDatabase.write",
  doing: "Changing Kiln's database",
  authorize: ({ user }) => platformAdministrator(user),
  locks: () => [shared(hearthKey)],
  run: ({ input, subject }) =>
    promiseEffect(() =>
      kilnDatabaseRequest(
        subject,
        input.relayId,
        "relay.platform.database.write",
        input.payload
      )
    ),
  audit: ({ input }) => ({
    id: "platform",
    kind: "platform",
    relayId: input.relayId,
  }),
})

/** A query or row change in Hearth's own database, through its Relay. */
export async function changeKilnDatabase(
  input: KilnDatabaseWrite
): Promise<unknown> {
  return runOperationPromise(writeKilnDatabase, input, await signedInPerson())
}

/** A read of Hearth's own database, through its Relay. */
export async function readKilnDatabase(
  relayId: string,
  payload: { readonly request: unknown }
): Promise<unknown> {
  const { requirePlatformAdministrator } =
    await import("@/server/platform-access.server")
  return kilnDatabaseRequest(
    (await requirePlatformAdministrator()).id,
    relayId,
    "relay.platform.database.read",
    payload
  )
}

async function kilnDatabaseRequest(
  subject: string | undefined,
  relayId: string,
  operation: "relay.platform.database.read" | "relay.platform.database.write",
  payload: { readonly readOnly?: boolean; readonly request: unknown }
): Promise<unknown> {
  const [relay, { databaseConnectionConfig }] = await Promise.all([
    platformRelay(relayId),
    import("@/lib/database-config"),
  ])
  const login = databaseConnectionConfig()
  return databaseRpc(
    relay,
    operation,
    {
      ...payload,
      databaseName: login.database,
      password: Redacted.value(login.password),
      username: login.user,
    },
    // The Relay stops database work after 25s; leave room for its reply.
    30_000,
    subject
  )
}

// Replaces what Hearth's database holds, so it holds Hearth whole.
const importIntoKilnDatabase = operation<{ readonly content: string }>()({
  name: "kilnDatabase.import",
  doing: "Importing into Kiln's database",
  authorize: ({ user }) => platformAdministrator(user),
  locks: () => [exclusive(hearthKey)],
  run: ({ input, subject }) =>
    promiseEffect(async () => {
      const [
        { importKilnDatabaseSql },
        { runAppEffect },
        { kilnInstallationId },
        { holdingRelayVolumeReferences },
        { kilnSettingsReplaced },
        { logDrainReplaced },
      ] = await Promise.all([
        import("@/server/kiln-database-dump.server"),
        import("@/effect/runtime"),
        import("@/effect/installation"),
        import("@/lib/volume-reference-hold.server"),
        import("@/server/kiln-settings.server"),
        import("@/server/log-drain.server"),
      ])
      // The App configurations it brings may name volumes these don't, so
      // every Relay stops counting what this Hearth sent before it commits.
      await holdingRelayVolumeReferences(
        () =>
          runAppEffect(
            "kilnDatabase.import",
            importKilnDatabaseSql(input.content, {
              installationId: kilnInstallationId(),
              now: Date.now(),
            })
          ),
        subject
      )
      // The settings table is the import's now, and the log drain.
      await runAppEffect("kilnDatabase.import.settings", kilnSettingsReplaced())
      await runAppEffect("kilnDatabase.import.logDrain", logDrainReplaced())
      return { imported: true as const }
    }),
  audit: () => ({ id: "platform", kind: "platform" }),
})

/** Runs a Kiln export against Hearth's own database. */
export async function importKilnExport(content: string) {
  return runOperationPromise(
    importIntoKilnDatabase,
    { content },
    await signedInPerson()
  )
}

// Restarts or repairs Kiln's services on their Relay, so it holds Hearth
// whole. It ends once the Relay has done it, or Hearth restarts with it.
const kilnPlatformAction = operation<
  RelayPlatformActionInput & { readonly relayId: string }
>()({
  name: "kilnPlatform.action",
  doing: "Restarting Kiln's services",
  authorize: ({ user }) => platformAdministrator(user),
  locks: () => [exclusive(hearthKey)],
  run: ({ input: { relayId, ...action }, subject }) =>
    promiseEffect(async () => {
      const [relay, { relayRpc }] = await Promise.all([
        platformRelay(relayId),
        import("@/lib/relay-connection"),
      ])
      return relayRpc(relay, "relay.platform.action", action, 240_000, subject)
    }),
  audit: ({ input }) => ({
    id: "platform",
    kind: "platform",
    relayId: input.relayId,
  }),
})

type KilnRestore = {
  /** A platform backup of this Kiln, or null to undo the last restore. */
  readonly backupId: string | null
  readonly relayId: string
}

// Replaces Hearth's database, with Hearth stopped, so it holds Hearth whole.
// It ends once the Relay has checked the backup: the Relay does the rest, and
// Hearth starts again on what was restored.
const kilnRestore = operation<KilnRestore>()({
  name: "kilnPlatform.restore",
  doing: "Restoring Kiln",
  authorize: ({ user }) => platformAdministrator(user),
  locks: () => [exclusive(hearthKey)],
  run: ({ input, subject }) =>
    Effect.gen(function* () {
      const source: Extract<
        RelayPlatformActionInput,
        { action: "restore" }
      >["source"] =
        input.backupId === null
          ? { kind: "undo" }
          : yield* kilnBackupSource(input.backupId, input.relayId)
      return yield* promiseEffect(async () => {
        const [relay, { relayRpc }] = await Promise.all([
          platformRelay(input.relayId),
          import("@/lib/relay-connection"),
        ])
        return relayRpc(
          relay,
          "relay.platform.action",
          { action: "restore", source },
          240_000,
          subject
        )
      })
    }),
  audit: ({ input }) => ({
    id: "platform",
    kind: "platform",
    relayId: input.relayId,
  }),
})

// Where the Relay reads a Kiln backup from: its own copy, or a bucket's by a
// signed link.
const kilnBackupSource = Effect.fnUntraced(function* (
  backupId: string,
  relayId: string
) {
  const backup = yield* getBackupCatalogRecordEffect(backupId)
  if (
    backup?.status !== "available" ||
    backup.targetKind !== "platform" ||
    backup.relayId !== relayId
  ) {
    return yield* Effect.fail(new Error("That Kiln backup isn't available"))
  }
  const copies = backup.artifacts.filter(({ status }) => status === "available")
  const copy =
    copies.find(({ storageId }) => storageId === null) ?? copies.at(0)
  const bytes = copy?.bytes ?? backup.bytes
  const checksumSha256 = copy?.checksumSha256 ?? backup.checksumSha256
  if (!copy || bytes === null || !checksumSha256) {
    return yield* Effect.fail(new Error("That Kiln backup isn't available"))
  }
  return {
    archive: yield* prepareFullBackupRestoreSource({
      artifactId: copy.id,
      bytes,
      checksumSha256,
      objectKey: copy.objectKey,
      storageId: copy.storageId,
    }),
    backupId,
    kind: "backup" as const,
  }
})

/** Puts a Kiln backup back, or what the last restore replaced. */
export async function restoreKilnBackup(input: KilnRestore): Promise<unknown> {
  return runOperationPromise(kilnRestore, input, await signedInPerson())
}

/** Restarts one of Kiln's services, or repairs them, on their Relay. */
export async function runKilnServiceAction(
  input: RelayPlatformActionInput & { readonly relayId: string }
): Promise<unknown> {
  return runOperationPromise(kilnPlatformAction, input, await signedInPerson())
}
