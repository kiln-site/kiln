import { createServerFn } from "@tanstack/react-start"
import {
  filesystemExpansionSchema,
  filesystemExpansionTokenSchema,
  relayControlDeadlineMs,
  relayHostAccessSchema,
  relayHostPackagesSchema,
  relayIdSchema,
  relayInstanceResourcesSchema,
  relayResourceHistoryMaxSamples,
} from "@workspace/contracts"
import { Effect } from "effect"
import { z } from "zod"

import { promiseEffect } from "@/effect/promise"
import { requireRelayPermission } from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import type { AccessPermission } from "@/lib/permissions"
import type { PersistedRelay } from "@/lib/relay-registry"
import { exclusive, partKey, relayKey } from "@/operations/lanes"
import {
  operation,
  runOperationPromise,
  signedIn,
} from "@/operations/operation"
import { requireEligibleResourceUser } from "@/server/auth"
import { databaseRpc, requiredRelay } from "@/server/managed-database-access"
import { authorizedRelay } from "@/server/relay-access"
import { relayWorkWait } from "@/server/relay-work.server"
import { mountRelayHostFilesOperation } from "@/server/relay-host-files.server"

const targetSchema = z.object({ relayId: relayIdSchema })
const restartSchema = targetSchema.extend({
  // Without waiting for the Relay's deployments and restores.
  now: z.boolean().optional(),
})
// `waits` when it lets what's running there finish first.
const restartResultSchema = z.object({ waits: z.boolean() })
const restartHostSchema = restartSchema.extend({
  password: z.string().max(128),
})

// The person an operation runs for, who may `permission` on the Relay.
const relayFor = (
  user: AuthenticatedUser | null,
  relayId: string,
  permission: AccessPermission
) =>
  signedIn(user).pipe(
    Effect.flatMap((person) =>
      promiseEffect(async () => {
        await requireRelayPermission({ permission, relayId, user: person })
        return { relay: await requiredRelay(relayId), user: person }
      })
    )
  )

const relayAudit = (relayId: string) => ({
  id: relayId,
  kind: "relay",
  relayId,
})

// Restarting the Relay or its host, and updating it, replace or stop its
// process, so they take the same part of it.
const relayProcess = (relayId: string) =>
  exclusive(partKey(relayKey(relayId), "process"))

export const getRelayHostAccess = createServerFn({ method: "GET" })
  .validator(targetSchema)
  .handler(async ({ data }) => {
    const { relay } = await authorizedRelay(data.relayId, "relay.read")
    return relayHostAccessSchema.parse(
      await databaseRpc(relay, "relay.host.read", {}, 15_000)
    )
  })

export const mountRelayHostFiles = createServerFn({ method: "POST" })
  .validator(targetSchema)
  .handler(async ({ data }) =>
    runOperationPromise(mountRelayHostFilesOperation, data, {
      user: await requireEligibleResourceUser(),
    })
  )

// Requires `relay.update`, as updating already restarts the Relay. Game
// servers, apps, and databases keep running.
const restartRelayProcess = operation<z.infer<typeof restartSchema>>()({
  name: "relay.restart",
  doing: "Restarting this Relay",
  authorize: ({ input, user }) => relayFor(user, input.relayId, "relay.update"),
  locks: ({ input }) => [relayProcess(input.relayId)],
  run: ({ context: { relay }, input, subject }) =>
    promiseEffect(async () => {
      await requireRelayNotUpdating(relay)
      return restartResultSchema.parse(
        await databaseRpc(
          relay,
          "relay.restart",
          { waitMs: input.now ? 0 : await relayWorkWait(relay.id) },
          30_000,
          subject
        )
      )
    }),
  audit: ({ input }) => relayAudit(input.relayId),
})

export const restartRelay = createServerFn({ method: "POST" })
  .validator(restartSchema)
  .handler(async ({ data }) =>
    runOperationPromise(restartRelayProcess, data, {
      user: await requireEligibleResourceUser(),
    })
  )

// Requires `relay.terminal`, as a root shell on the host could reboot it
// anyway, and the account password, as it takes down everything on the host.
const rebootRelayHost = operation<z.infer<typeof restartHostSchema>>()({
  name: "relay.host.restart",
  doing: "Restarting this Relay",
  authorize: ({ input, user }) =>
    relayFor(user, input.relayId, "relay.terminal").pipe(
      Effect.tap(({ user: person }) =>
        promiseEffect(async () => {
          const { requireAccountPassword } = await import("@/lib/auth-password")
          await requireAccountPassword(person, input.password)
        })
      )
    ),
  locks: ({ input }) => [relayProcess(input.relayId)],
  run: ({ context: { relay }, input, subject }) =>
    promiseEffect(async () => {
      await requireRelayNotUpdating(relay)
      return restartResultSchema.parse(
        await databaseRpc(
          relay,
          "relay.host.restart",
          { waitMs: input.now ? 0 : await relayWorkWait(relay.id) },
          120_000,
          subject
        )
      )
    }),
  audit: ({ input }) => relayAudit(input.relayId),
})

export const inspectRelayFilesystem = createServerFn({ method: "GET" })
  .validator(targetSchema)
  .handler(async ({ data }) => {
    const { relay, user } = await authorizedRelay(
      data.relayId,
      "relay.terminal"
    )
    return filesystemExpansionSchema.parse(
      await databaseRpc(
        relay,
        "relay.host.filesystem.inspect",
        {},
        relayControlDeadlineMs("relay.host.filesystem.inspect"),
        user.id
      )
    )
  })

const expandSchema = targetSchema.extend({
  token: filesystemExpansionTokenSchema,
})
const expandHostFilesystem = operation<z.infer<typeof expandSchema>>()({
  name: "relay.host.filesystem.expand",
  doing: "Expanding the node’s filesystem",
  authorize: ({ input, user }) =>
    relayFor(user, input.relayId, "relay.terminal"),
  // Keep a restart or update from interrupting the host command.
  locks: ({ input }) => [relayProcess(input.relayId)],
  run: ({ context: { relay }, input, subject }) =>
    promiseEffect(async () => {
      await requireRelayNotUpdating(relay)
      const result = await databaseRpc(
        relay,
        "relay.host.filesystem.expand",
        { token: input.token },
        relayControlDeadlineMs("relay.host.filesystem.expand"),
        subject
      )
      return z.object({ totalBytes: z.number().int().positive() }).parse(result)
    }),
  audit: ({ input }) => relayAudit(input.relayId),
})

export const expandRelayFilesystem = createServerFn({ method: "POST" })
  .validator(expandSchema)
  .handler(async ({ data }) =>
    runOperationPromise(expandHostFilesystem, data, {
      user: await requireEligibleResourceUser(),
    })
  )

// The host's package manager, for those with a root shell on it, who could
// run it themselves. Refreshing asks what an update would change.
export const getRelayHostPackages = createServerFn({ method: "GET" })
  .validator(targetSchema.extend({ refresh: z.boolean() }))
  .handler(async ({ data }) => {
    const user = await requireEligibleResourceUser()
    await requireRelayPermission({
      permission: "relay.terminal",
      relayId: data.relayId,
      user,
    })
    const relay = await requiredRelay(data.relayId)
    return relayHostPackagesSchema.parse(
      await databaseRpc(
        relay,
        "relay.host.packages.read",
        { refresh: data.refresh },
        relayControlDeadlineMs("relay.host.packages.read"),
        user.id
      )
    )
  })

const updateHostPackagesProcess = operation<z.infer<typeof targetSchema>>()({
  name: "relay.host.packages.update",
  doing: "Updating this Relay's host packages",
  authorize: ({ input, user }) =>
    relayFor(user, input.relayId, "relay.terminal"),
  // Only starting it: the host holds the run, however long it takes.
  locks: ({ input }) => [
    exclusive(partKey(relayKey(input.relayId), "host-packages")),
  ],
  run: ({ context: { relay }, subject }) =>
    promiseEffect(async () => {
      await databaseRpc(
        relay,
        "relay.host.packages.update",
        {},
        relayControlDeadlineMs("relay.host.packages.update"),
        subject
      )
      return { updating: true }
    }),
  audit: ({ input }) => relayAudit(input.relayId),
})

export const updateRelayHostPackages = createServerFn({ method: "POST" })
  .validator(targetSchema)
  .handler(async ({ data }) =>
    runOperationPromise(updateHostPackagesProcess, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export const restartRelayHost = createServerFn({ method: "POST" })
  .validator(restartHostSchema)
  .handler(async ({ data }) =>
    runOperationPromise(rebootRelayHost, data, {
      user: await requireEligibleResourceUser(),
    })
  )

async function requireRelayNotUpdating(relay: PersistedRelay): Promise<void> {
  const { isRelayUpdateStarted } = await import("@/lib/relay-connection")
  if (isRelayUpdateStarted(relay.id)) {
    throw new Error("Wait for this Relay's update to finish.")
  }
}

// The Relay's latest sample of its own usage, from the node this process's
// control socket last received: no Relay round trip, so the Relay's meters
// can poll it.
export const getRelayResources = createServerFn({ method: "GET" })
  .validator(targetSchema)
  .handler(async ({ data }) => {
    await authorizedRelay(data.relayId, "relay.read")
    const { relayConnectionNode } = await import("@/lib/relay-connection")
    const node = relayConnectionNode(data.relayId)
    return {
      resources: node?.relayResources ?? null,
      startedAt: node?.startedAt ?? null,
    }
  })

// Recent samples, to fill the meters' history when they open.
export const getRelayResourceHistory = createServerFn({ method: "GET" })
  .validator(targetSchema)
  .handler(async ({ data }) => {
    const { relay } = await authorizedRelay(data.relayId, "relay.read")
    return relayResourceHistorySchema.parse(
      await databaseRpc(relay, "relay.resources.read", {}, 15_000)
    ).history
  })

const relayResourceHistorySchema = z.object({
  history: z
    .array(relayInstanceResourcesSchema)
    .max(relayResourceHistoryMaxSamples),
})
