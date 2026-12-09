import {
  appIdFromFileRoot,
  isRelayFileRoot,
  relayControlDeadlineMs,
  relayFileContentSchema,
  relayFileMutationInputSchema,
  relayFileMutationResultSchema,
  relayRemoteFileUploadResultSchema,
  relayRemoteFileUploadSchema,
  type RelayFileMutationInput,
  type RelaySaveFileInput,
} from "@workspace/contracts"
import { Effect } from "effect"

import { promiseEffect } from "@/effect/promise"
import { runAppEffect } from "@/effect/runtime"
import { requireFileRootPermission } from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { recordFileEdited } from "@/lib/file-activity"
import { fileRootKey } from "@/lib/file-lanes"
import type { FileRootAccess } from "@/lib/file-root-permissions"
import { publishRealtimeChange } from "@/lib/realtime-source.server"
import { invalidateRelayCache, relayCachePolicy } from "@/lib/relay-client"
import { relayRpc } from "@/lib/relay-connection"
import { shared } from "@/operations/lanes"
import { asking, operation } from "@/operations/operation"
import { instanceRelay, relayFetch } from "@/server/relay-snapshots.server"

// Changes to the files of a game server, an App's folder, a database's dumps
// or a Relay's host files, each an operation (docs/hearth-operations.md) the
// pages and the CLI run alike. A file root's ID names whose files they are
// (`app:<id>`, `database:<id>`, `relay:<id>`, or a game server's own ID).

/** A file in a file root, on the Relay it is on. */
export interface FileTarget {
  readonly instanceId: string
  readonly relayId: string
  readonly path: string
}

/**
 * A change to the files of a file root, holding what they belong to shared
 * (`fileRootKey`): the Relay orders the writes, and a deletion or restore of
 * it waits for them.
 */
export const fileOperation = <
  Input extends { readonly instanceId: string; readonly relayId: string },
  A,
>(definition: {
  readonly name: string
  readonly doing: string
  readonly access: (input: Input) => FileRootAccess
  /** The change, for the person who asked and as a Relay is told they did. */
  readonly run: (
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
        Effect.tap(({ person }) =>
          promiseEffect(() =>
            requireFileRootPermission(
              person,
              args.input.relayId,
              args.input.instanceId,
              definition.access(args.input)
            )
          )
        )
      ),
    locks: ({ input }) => [
      shared(fileRootKey(input.relayId, input.instanceId)),
    ],
    run: ({ context: { person, subject }, input }) =>
      promiseEffect(() => definition.run(person, input, subject)),
    audit: ({ input }) => {
      const appId = appIdFromFileRoot(input.instanceId)
      return isRelayFileRoot(input.instanceId)
        ? { id: input.relayId, kind: "relay", relayId: input.relayId }
        : appId
          ? { id: appId, kind: "app", relayId: input.relayId }
          : { id: input.instanceId, kind: "instance", relayId: input.relayId }
    },
  })

/**
 * Saves one file's text, as the editor does: up to the 2 MiB the Relay
 * edits, unless it changed since `expectedModifiedAt`. One that isn't there
 * yet is created, with any folders it needs.
 */
export const saveFile = fileOperation({
  name: "files.save",
  doing: "Saving a file here",
  access: () => "write",
  run: async (_user, data: FileTarget & RelaySaveFileInput, subject) => {
    const { instanceId, path, relayId, ...input } = data
    const relay = await instanceRelay(relayId)
    const response = await relayFetch(
      relay,
      `/v1/instances/${encodeURIComponent(instanceId)}/file?path=${encodeURIComponent(path)}`,
      { method: "PUT", body: JSON.stringify(input) },
      undefined,
      subject
    )
    const file = relayFileContentSchema.parse(await response.json())
    await recordFileActivityBestEffort(
      "edit",
      recordFileEdited(relay.id, instanceId, path),
      relay.id,
      instanceId
    )
    return file
  },
})

/**
 * Has the Relay download a file from an HTTPS address into the file root,
 * replacing whatever is at `path`. The address carries no credentials, and
 * the Relay checks where it leads before it connects.
 */
export const uploadFileFromUrl = fileOperation({
  name: "files.upload-url",
  doing: "Uploading a file here",
  access: () => "write",
  run: async (_user, data: FileTarget & { readonly url: string }, subject) => {
    const relay = await instanceRelay(data.relayId)
    const uploaded = relayRemoteFileUploadResultSchema.parse(
      await relayRpc(
        relay,
        "instance.files.upload-url",
        relayRemoteFileUploadSchema.parse({
          instanceId: data.instanceId,
          path: data.path,
          url: data.url,
        }),
        relayControlDeadlineMs("instance.files.upload-url"),
        subject
      )
    )
    await runAppEffect(
      "relay.tree.invalidate",
      invalidateRelayCache(relayCachePolicy.tree(relay.id, data.instanceId))
    )
    await recordFileActivityBestEffort(
      "edit",
      recordFileEdited(relay.id, data.instanceId, uploaded.path),
      relay.id,
      data.instanceId
    )
    return uploaded
  },
})

type FileChange = Omit<FileTarget, "path"> & RelayFileMutationInput

/**
 * Renames, moves, deletes, duplicates, archives or unarchives files, or
 * makes a folder, as the Files page's actions do. Deleting takes the
 * permission to delete files; the rest, to change them.
 */
export const changeFiles = fileOperation({
  name: "files.change",
  doing: "Changing files here",
  access: (input: FileChange) =>
    input.operation === "delete" ? "delete" : "write",
  run: async (_user, data: FileChange, subject) => {
    const relay = await instanceRelay(data.relayId)
    const input = relayFileMutationInputSchema.parse(data)
    const response = await relayFetch(
      relay,
      `/v1/instances/${encodeURIComponent(data.instanceId)}/file-mutations`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
      undefined,
      subject
    )
    const result = relayFileMutationResultSchema.parse(await response.json())
    await runAppEffect(
      "relay.tree.invalidate",
      invalidateRelayCache(relayCachePolicy.tree(relay.id, data.instanceId))
    )
    return result
  },
})

/**
 * Records a file's view or edit among its root's recent files, then tells
 * open pages. The change it follows went through either way, so a failure
 * here is only logged.
 */
export async function recordFileActivityBestEffort(
  kind: "edit" | "view",
  operation: Promise<void>,
  relayId: string,
  instanceId: string
): Promise<void> {
  await Effect.runPromise(
    Effect.tryPromise({
      try: () => operation,
      catch: (cause) => cause,
    }).pipe(
      Effect.tap(() =>
        Effect.sync(() => publishFileActivityChange(relayId, instanceId))
      ),
      Effect.catch((cause) =>
        Effect.sync(() => {
          console.warn(
            `[Kiln Files] The ${kind} succeeded, but its recent-file activity could not be recorded:`,
            cause
          )
        })
      )
    )
  )
}

/** Tells pages showing a file root's recent files that they changed. */
export function publishFileActivityChange(
  relayId: string,
  instanceId: string
): void {
  publishRealtimeChange({
    audience: { kind: "relays", relayIds: [relayId] },
    scope: { instanceId, relayId },
    topics: ["file-activity"],
    type: "hearth.invalidate",
  })
}
