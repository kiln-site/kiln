import { createServerFn } from "@tanstack/react-start"
import {
  relayDockerCleanupRequestSchema,
  relayDockerPolicySchema,
  relayDockerPolicyWriteSchema,
  relayDockerCleanupStartSchema,
  relayDockerStorageSchema,
  relayIdSchema,
} from "@workspace/contracts"
import { Effect } from "effect"
import { z } from "zod"

import { promiseEffect } from "@/effect/promise"
import { requireRelayPermission } from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { exclusive, partKey, relayKey } from "@/operations/lanes"
import {
  operation,
  runOperationPromise,
  signedIn,
} from "@/operations/operation"
import { requireEligibleResourceUser } from "@/server/auth"
import { databaseRpc, requiredRelay } from "@/server/managed-database-access"
import { authorizedRelay } from "@/server/relay-access"

const targetSchema = z.object({ relayId: relayIdSchema })
const cleanupSchema = targetSchema.extend(relayDockerCleanupRequestSchema.shape)

// What Docker holds on a Relay's host, and what a cleanup could remove of
// it. Docker counts every image's layers to answer, so it can take a while.
export const getRelayDockerStorage = createServerFn({ method: "GET" })
  .validator(targetSchema)
  .handler(async ({ data }) => {
    const { relay } = await authorizedRelay(data.relayId, "relay.read")
    return relayDockerStorageSchema.parse(
      await databaseRpc(relay, "relay.docker.storage", {}, 90_000)
    )
  })

const configureDocker = ({
  input,
  user,
}: {
  input: z.infer<typeof targetSchema>
  user: AuthenticatedUser | null
}) =>
  signedIn(user).pipe(
    Effect.flatMap((person) =>
      promiseEffect(async () => {
        await requireRelayPermission({
          permission: "relay.configure",
          relayId: input.relayId,
          user: person,
        })
        return { relay: await requiredRelay(input.relayId), user: person }
      })
    )
  )

export const getRelayDockerPolicy = createServerFn({ method: "GET" })
  .validator(targetSchema)
  .handler(async ({ data }) => {
    const { relay } = await authorizedRelay(data.relayId, "relay.configure")
    return relayDockerPolicySchema.parse(
      await databaseRpc(relay, "relay.docker.policy.read", {}, 30_000)
    )
  })

const savePolicySchema = targetSchema.extend(relayDockerPolicyWriteSchema.shape)
const savePolicy = operation<z.infer<typeof savePolicySchema>>()({
  name: "relay.docker.policy.write",
  doing: "Saving Docker cleanup settings",
  authorize: configureDocker,
  locks: ({ input }) => [
    exclusive(partKey(relayKey(input.relayId), "docker-cleanup")),
  ],
  run: ({ context: { relay }, input, subject }) =>
    promiseEffect(async () =>
      relayDockerPolicySchema.parse(
        await databaseRpc(
          relay,
          "relay.docker.policy.write",
          {
            previous: input.previous,
            policy: input.policy,
          },
          30_000,
          subject
        )
      )
    ),
  audit: ({ input }) => ({
    id: input.relayId,
    kind: "relay",
    relayId: input.relayId,
  }),
})

export const saveRelayDockerPolicy = createServerFn({ method: "POST" })
  .validator(savePolicySchema)
  .handler(async ({ data }) =>
    runOperationPromise(savePolicy, data, {
      user: await requireEligibleResourceUser(),
    })
  )

// Starts a cleanup on the Relay that removes what its hourly passes would,
// without waiting a day for images no Kiln container uses, and what the
// person chose besides. It runs in the background; the storage figures
// show it until it's done, and the Relay runs one at a time.
const cleanUpRelayDockerOperation = operation<z.infer<typeof cleanupSchema>>()({
  name: "relay.docker.cleanup",
  doing: "Cleaning up this Relay's Docker",
  authorize: configureDocker,
  locks: ({ input }) => [
    exclusive(partKey(relayKey(input.relayId), "docker-cleanup")),
  ],
  run: ({ context: { relay }, input, subject }) =>
    promiseEffect(async () =>
      relayDockerCleanupStartSchema.parse(
        await databaseRpc(
          relay,
          "relay.docker.cleanup",
          {
            buildCache: input.buildCache,
            unknownImages: input.unknownImages,
          },
          30_000,
          subject
        )
      )
    ),
  audit: ({ input }) => ({
    id: input.relayId,
    kind: "relay",
    relayId: input.relayId,
  }),
})

export const cleanUpRelayDocker = createServerFn({ method: "POST" })
  .validator(cleanupSchema)
  .handler(async ({ data }) =>
    runOperationPromise(cleanUpRelayDockerOperation, data, {
      user: await requireEligibleResourceUser(),
    })
  )
