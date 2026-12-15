import { relayHostFilesMountSchema } from "@workspace/contracts"
import { Effect } from "effect"

import { promiseEffect } from "@/effect/promise"
import { requireRelayPermission } from "@/lib/access-control"
import { exclusive, partKey, relayKey } from "@/operations/lanes"
import { operation, signedIn } from "@/operations/operation"
import { databaseRpc, requiredRelay } from "@/server/managed-database-access"

// Mounting a Relay's host files, for its Files page and the CLI alike
// (`relay-host.ts` holds the page's server function).

type MountHostFilesInput = { relayId: string }

// Restarts the Relay with its host's filesystem mounted, or says it already
// is. The Relay puts itself back as it was if its replacement doesn't start.
export const mountRelayHostFilesOperation = operation<MountHostFilesInput>()({
  name: "relay.hostFiles.mount",
  doing: "Opening this Relay's host files",
  authorize: ({ input, user }) =>
    signedIn(user).pipe(
      Effect.flatMap((person) =>
        promiseEffect(async () => {
          await requireRelayPermission({
            permission: "relay.files.mount",
            relayId: input.relayId,
            user: person,
          })
          return { relay: await requiredRelay(input.relayId) }
        })
      )
    ),
  locks: ({ input }) => [
    exclusive(partKey(relayKey(input.relayId), "host-files")),
  ],
  run: ({ context: { relay }, subject }) =>
    promiseEffect(async () =>
      relayHostFilesMountSchema.parse(
        await databaseRpc(relay, "relay.host.files.mount", {}, 60_000, subject)
      )
    ),
  audit: ({ input }) => ({
    id: input.relayId,
    kind: "relay",
    relayId: input.relayId,
  }),
})
