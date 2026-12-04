import { randomBytes } from "node:crypto"
import { Effect } from "effect"
import {
  RELAY_VOLUME_REFERENCES_PENDING,
  relayVolumeSchema,
  relayVolumesSchema,
} from "@workspace/contracts"
import { z } from "zod"

import { ResourceNotFoundError, StateConflictError } from "@/effect/errors"
import { importRelayAppVolumeReferencesEffect } from "@/effect/managed-apps"
import { promiseEffect } from "@/effect/promise"
import { requireRelayPermission } from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { backupTargetKey } from "@/lib/backup-lanes"
import { runAppEffect } from "@/effect/runtime"
import {
  appVolumesInputSchema,
  createVolumeSchema,
  deleteVolumeSchema,
  renameVolumeSchema,
} from "@/lib/relay-volume-requests"
import { requireDeleteConfirmationEffect } from "@/lib/delete-confirmation.server"
import {
  awaitResourceDeletion,
  requestResourceDeletionEffect,
} from "@/lib/resource-deletion.server"
import { publishRealtimeChange } from "@/lib/realtime-source.server"
import { requireBackupTargetPermission } from "@/server/backup-target-access.server"
import {
  exclusive,
  partKey,
  relayKey,
  resourceKey,
  shared,
} from "@/operations/lanes"
import {
  operation,
  runOperationPromise,
  signedIn,
  type PersonCaller,
} from "@/operations/operation"
import { appVolumesOf } from "@/lib/app-volumes"
import { authorizedAppFor } from "@/server/app-access"
import { databaseRpc, requiredRelay } from "@/server/managed-database-access"
import { authorizedRelayFor } from "@/server/relay-access"

// A Relay's volumes, read and changed for its Volumes page, an App's, and
// the CLI alike (`relay-volumes.ts` holds the pages' server functions).

// A Relay's Docker named volumes, with what mounts and uses each, what Apps
// mount that no volume Kiln manages holds, and whether the Relay knows yet
// which volumes every Hearth's Apps' configurations name; Hearth sends its
// own when it connects. Docker measures every volume for their sizes, so
// this can take a while. Its page and the CLI read them alike.
export async function relayVolumesFor(
  user: AuthenticatedUser,
  relayId: string
) {
  const relay = await authorizedRelayFor(user, relayId, "relay.read")
  const { filesAvailable, measuring, missing, protection, uncovered, volumes } =
    relayVolumesSchema.parse(
      await databaseRpc(relay, "relay.volumes.read", {}, 30_000)
    )
  // This Hearth's own import failed and is being sent again.
  const { relayVolumeReferencesState } = await import("@/lib/relay-connection")
  const retrying =
    !protection.ready && relayVolumeReferencesState(relay.id) === "retrying"
  return {
    filesAvailable,
    measuring,
    // Volumes Apps name that the Relay doesn't have.
    missing,
    protection: { ...protection, retrying },
    uncovered,
    volumes,
  }
}

// The volumes one App owns or uses, for those who can read that App, who may
// not be able to read its Relay. Whether the Relay knows yet which volumes
// configurations name says whether one that's missing is really gone. Its
// page and the CLI read them alike. A read that `signal` gives up on stops
// asking the Relay.
export async function appVolumesFor(
  user: AuthenticatedUser,
  data: z.infer<typeof appVolumesInputSchema>,
  signal?: AbortSignal
) {
  const { relay } = await authorizedAppFor(user, data, "app.read")
  const { filesAvailable, measuring, protection, uncovered, volumes } =
    relayVolumesSchema.parse(
      await databaseRpc(
        relay,
        "relay.volumes.read",
        {},
        30_000,
        undefined,
        signal
      )
    )
  // Only whether: why not names other Hearths, which are the Relay's.
  return {
    filesAvailable,
    measuring,
    referencesKnown: protection.ready,
    // Where its image keeps data that nothing is mounted at: Docker makes
    // a new, empty volume there on every deploy.
    unkept: uncovered.flatMap((mount) =>
      mount.appId === data.appId && mount.kind === "anonymous"
        ? [{ path: mount.destination, service: mount.service }]
        : []
    ),
    volumes: appVolumesOf(volumes, data.appId),
  }
}

// The person an operation runs for, who may configure the Relay.
const relayConfigurator = (user: AuthenticatedUser | null, relayId: string) =>
  signedIn(user).pipe(
    Effect.tap((person) =>
      promiseEffect(() =>
        requireRelayPermission({
          permission: "relay.configure",
          relayId,
          user: person,
        })
      )
    )
  )

// Holds the volume it creates, by the ID it settles first, and its Relay
// shared, so the Relay isn't removed meanwhile.
export const createVolume = operation<z.infer<typeof createVolumeSchema>>()({
  name: "volume.create",
  doing: "Creating this volume",
  authorize: ({ input, user }) =>
    relayConfigurator(user, input.relayId).pipe(
      Effect.map(() => ({ id: randomBytes(20).toString("hex") }))
    ),
  locks: ({ context, input }) => [
    exclusive(resourceKey("volume", input.relayId, context.id)),
    shared(relayKey(input.relayId)),
  ],
  run: ({ context: { id }, input: data, subject }) =>
    promiseEffect(async () => {
      const relay = await requiredRelay(data.relayId)
      const volume = relayVolumeSchema.parse(
        await databaseRpc(
          relay,
          "relay.volumes.create",
          { id, name: data.name },
          30_000,
          subject
        )
      )
      publishRelayVolumesChange(relay.id)
      return volume
    }),
  audit: ({ context, input }) => ({
    id: context.id,
    kind: "volume",
    relayId: input.relayId,
  }),
})

// Holds its name, and shared what the volume belongs to: itself, or the App
// that owns it, whose deletion takes it.
export const renameVolume = operation<z.infer<typeof renameVolumeSchema>>()({
  name: "volume.rename",
  doing: "Renaming this volume",
  authorize: ({ input, user }) => relayConfigurator(user, input.relayId),
  locks: ({ input }) => [
    exclusive(
      partKey(resourceKey("volume", input.relayId, input.volumeId), "name")
    ),
    shared(
      backupTargetKey(input.relayId, { id: input.volumeId, kind: "volume" })
    ),
  ],
  run: ({ input: data, subject }) =>
    promiseEffect(() => renameVolumeHandler(data, subject)),
  audit: ({ input }) => ({
    id: input.volumeId,
    kind: "volume",
    relayId: input.relayId,
  }),
})

async function renameVolumeHandler(
  data: z.infer<typeof renameVolumeSchema>,
  subject: string | undefined
) {
  const relay = await requiredRelay(data.relayId)
  await databaseRpc(
    relay,
    "relay.volumes.rename",
    { id: data.volumeId, name: data.name },
    30_000,
    subject
  )
  publishRelayVolumesChange(relay.id)
  return { renamed: true }
}

// Frozen, backed up if asked, then deleted, as one durable deletion that
// takes the volume's lanes itself, asked by someone who may configure its
// Relay, typed its name and gave their password.
export const deleteVolume = operation<z.infer<typeof deleteVolumeSchema>>()({
  name: "volume.delete",
  doing: "Deleting this volume",
  authorize: ({ input, user }) =>
    Effect.gen(function* () {
      const person = yield* relayConfigurator(user, input.relayId)
      const relay = yield* promiseEffect(() => requiredRelay(input.relayId))
      const volume = yield* promiseEffect(() =>
        deletableVolume(relay, input.volumeId)
      )
      yield* requireDeleteConfirmationEffect({
        confirmation: input.confirmation,
        name: volume.name,
        password: input.password,
        user: person,
      })
      if (input.createBackup) {
        yield* promiseEffect(() =>
          requireBackupTargetPermission(
            person,
            relay.id,
            { id: input.volumeId, kind: "volume" },
            "backup.create"
          )
        )
      }
      return { person }
    }),
  locks: () => [],
  run: ({ actor, context: { person }, input }) =>
    requestResourceDeletionEffect({
      credentialId: actor.credentialId,
      finalBackup: input.createBackup,
      kind: "volume",
      relayId: input.relayId,
      resourceId: input.volumeId,
      storageId: input.storageId,
      user: person,
    }),
  audit: ({ input }) => ({
    id: input.volumeId,
    kind: "volume",
    relayId: input.relayId,
  }),
})

/**
 * Deletes a volume for whoever asked, from its page or the CLI, and waits a
 * while for it to end. One that outlasts the wait goes on in the background
 * (`ResourceDeletionContinuesError`); one that stops says why.
 */
export async function deleteVolumeFor(
  caller: PersonCaller,
  input: z.input<typeof deleteVolumeSchema>
): Promise<{ readonly deleted: true }> {
  const deletion = await runOperationPromise(
    deleteVolume,
    deleteVolumeSchema.parse(input),
    caller
  )
  await awaitResourceDeletion(deletion)
  publishRelayVolumesChange(input.relayId)
  return { deleted: true }
}

// The volume, refused while anything uses it, as its Relay refuses to
// freeze it then: an App's configuration that names it, deployed or not, or
// a container that mounts it. A Relay still waiting for this Hearth's Apps'
// configured volumes, as when a connect's import failed, gets them first;
// one waiting for another Hearth's still refuses.
async function deletableVolume(
  relay: Parameters<typeof databaseRpc>[0],
  volumeId: string
) {
  const read = async () =>
    relayVolumesSchema.parse(
      await databaseRpc(relay, "relay.volumes.read", {}, 30_000)
    )
  let listed = await read()
  if (!listed.protection.ready) {
    await importVolumeReferences(relay.id)
    listed = await read()
  }
  const volume = listed.volumes.find((candidate) => candidate.id === volumeId)
  if (!volume) {
    throw new ResourceNotFoundError({
      message: "Volume not found on this Relay",
      resource: "volume",
    })
  }
  if (!listed.protection.ready) {
    throw new StateConflictError({
      message: `${RELAY_VOLUME_REFERENCES_PENDING}: ${listed.protection.reason}`,
    })
  }
  const configured = volume.users.filter((user) => user.configured).length
  if (configured > 0) {
    throw new StateConflictError({
      message:
        configured === 1
          ? "An App's configuration mounts this volume; remove it there first"
          : `${configured} Apps' configurations mount this volume; remove it there first`,
    })
  }
  const [first, ...others] = volume.mounts
  if (first) {
    throw new StateConflictError({
      message:
        others.length === 0
          ? `${first.container} mounts this volume; remove it first`
          : `${others.length + 1} containers mount this volume; remove them first`,
    })
  }
  return volume
}

async function importVolumeReferences(relayId: string): Promise<void> {
  await runAppEffect(
    "relay.volumes.references.import",
    importRelayAppVolumeReferencesEffect(relayId)
  )
}

function publishRelayVolumesChange(relayId: string): void {
  publishRealtimeChange({
    audience: { kind: "relays", relayIds: [relayId] },
    scope: { relayId },
    topics: ["relay-volumes"],
    type: "hearth.invalidate",
  })
}
