import { createServerFn, createServerOnlyFn } from "@tanstack/react-start"
import {
  type DockerCleanupSelection,
  relayDockerCleanupRequestSchema,
  relayDockerCleanupResultSchema,
  type RelayDockerCleanupInput,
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
  type PersonCaller,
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

// Both forms hold the same lane and use the Relay's cleanup policy. An
// interactive request returns as soon as the Relay starts its worker. A
// scheduled pass reports its result before the schedule continues.
const cleanupOperation = <Input extends { relayId: string }, Result>(
  request: (input: Input) => RelayDockerCleanupInput,
  timeoutMs: number,
  read: (response: unknown) => Result
) =>
  operation<Input>()({
    name: "relay.docker.cleanup",
    doing: "Cleaning up this Relay's Docker",
    authorize: configureDocker,
    locks: ({ input }) => [
      exclusive(partKey(relayKey(input.relayId), "docker-cleanup")),
    ],
    run: ({ context: { relay }, input, subject }) =>
      promiseEffect(async () =>
        read(
          await databaseRpc(
            relay,
            "relay.docker.cleanup",
            request(input),
            timeoutMs,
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

const cleanUpRelayDockerOperation = cleanupOperation(
  ({ buildCache, unknownImages }: z.infer<typeof cleanupSchema>) => ({
    mode: "manual",
    buildCache,
    unknownImages,
  }),
  30_000,
  (response) => relayDockerCleanupStartSchema.parse(response)
)

const scheduledCleanup = cleanupOperation(
  ({
    selection,
  }: {
    relayId: string
    selection: DockerCleanupSelection | null
  }) => ({ mode: "scheduled", selection }),
  10 * 60_000,
  (response) => {
    const { error } = relayDockerCleanupResultSchema.parse(response)
    if (error !== null) throw new Error(error || "Docker cleanup failed")
  }
)

export const runScheduledDockerCleanup = createServerOnlyFn(
  (caller: PersonCaller, relayId: string, selection?: DockerCleanupSelection) =>
    runOperationPromise(
      scheduledCleanup,
      { relayId, selection: selection ?? null },
      caller
    )
)

export const cleanUpRelayDocker = createServerFn({ method: "POST" })
  .validator(cleanupSchema)
  .handler(async ({ data }) =>
    runOperationPromise(cleanUpRelayDockerOperation, data, {
      user: await requireEligibleResourceUser(),
    })
  )
