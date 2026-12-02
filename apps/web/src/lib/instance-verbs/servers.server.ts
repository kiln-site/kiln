import {
  MAXIMUM_INSTANCE_NAME_LENGTH,
  instanceNouns,
  instancePowerPermission,
  projectRelayInstanceOverview,
  relayInstanceNameSchema,
  relayInstanceSchema,
  resolveResourceLimits,
  resourceLimitsInputSchema,
  resourceLimitsSchema,
  type RelayInstance,
} from "@workspace/contracts"
import { Effect } from "effect"
import { z } from "zod"

import { promiseEffect } from "@/effect/promise"
import {
  instanceDeletionNameEffect,
  requireDeleteConfirmationEffect,
} from "@/lib/delete-confirmation.server"
import { dnsKey, serverDeployDnsLocks } from "@/lib/dns-operations"
import { updateInstanceSourceNameEffect } from "@/lib/instance-registry"
import { publishRealtimeChange } from "@/lib/realtime-source.server"
import { invalidateRelayCache, relayCachePolicy } from "@/lib/relay-client"
import type { PersistedRelay } from "@/lib/relay-registry"
import {
  instanceScope,
  resolveScopeAuthorization,
} from "@/lib/scope-authorization.server"
import { exclusive } from "@/operations/lanes"
import { provisionInstanceDomainBestEffort } from "@/server/addresses.server"
import { requiredRelayInstance } from "@/server/bricks.server"
import { redeployServer } from "@/server/instance-deploy.server"

import {
  askRelay,
  asked,
  relayOf,
  resourceVerb,
  withoutVolumes,
  type InstanceVerbs,
} from "./kind.server"

// A game server's Relay keeps it, name and limits included, and tells every
// open page of a change itself: what Hearth does after one is drop what it
// had cached of that Relay and pass the server on as it is now.

const serverChanged = (relay: PersistedRelay, instance: RelayInstance) =>
  invalidateRelayCache(relayCachePolicy.snapshot(relay.id)).pipe(
    Effect.andThen(
      Effect.sync(() =>
        publishRealtimeChange({
          instance,
          relayId: relay.id,
          type: "instance.upsert",
        })
      )
    )
  )

// What whoever changed it is shown: never its startup answers or its
// Brick's source, either of which can hold a credential, and which changing
// its power, limits or name doesn't take reading.
const answered = (relay: PersistedRelay, instance: RelayInstance) => ({
  kind: "server" as const,
  server: { ...projectRelayInstanceOverview(instance), relayId: relay.id },
})

const limitsSchema = z.object({ limits: resourceLimitsInputSchema })
const nameSchema = z.object({ name: relayInstanceNameSchema })

export const servers = {
  kind: "server",
  noun: instanceNouns.server,

  power: resourceVerb({
    doing: "Changing this game server's power",
    permission: ({ action }) => instancePowerPermission(action),
    lock: { part: "power" },
    // Starting it provisions its domains.
    alsoLocks: (target) => [
      exclusive(
        dnsKey({
          relayId: target.relayId,
          resourceId: target.id,
          resourceType: "instance",
        })
      ),
    ],
    run: Effect.fnUntraced(function* (asker, target, { action }) {
      const relay = yield* relayOf(target)
      const instance = yield* askRelay(
        relay,
        "instance.action",
        { action, id: target.id, kind: "instance" },
        relayInstanceSchema.parse,
        asker
      )
      if (action === "start" || action === "restart") {
        yield* promiseEffect(() =>
          provisionInstanceDomainBestEffort(instance, relay.id)
        )
      }
      yield* serverChanged(relay, instance)
      return answered(relay, instance)
    }),
  }),

  // Its image pulled anew and its container replaced, with nothing about
  // it changed. It replaces the server, so everything else on it waits,
  // and it provisions its domains afterwards.
  deploy: resourceVerb({
    doing: "Deploying this game server again",
    permission: () => "instance.deploy",
    lock: "whole",
    alsoLocks: (target) => serverDeployDnsLocks(target.relayId, target.id),
    run: Effect.fnUntraced(function* (asker, target) {
      const relay = yield* relayOf(target)
      const instance = yield* promiseEffect(() =>
        redeployServer(relay, target.id, {
          subject: asker.subject,
          trigger: "reinstall",
          userId: asker.person.id,
        })
      )
      return answered(relay, instance)
    }),
  }),

  // Saved at once; the game server takes them the next time it restarts.
  // What's asked is a patch: a limit left out keeps what its Relay has saved
  // now, read under the lane every change of its limits holds, so changes
  // to different limits never undo each other. A page sends them all.
  limits: resourceVerb({
    doing: "Changing this game server's limits",
    permission: () => "instance.limits.write",
    lock: { part: "config" },
    run: Effect.fnUntraced(function* (asker, target, input) {
      const { limits: patch } = yield* asked(
        limitsSchema,
        input,
        "A game server's limits are its memory, CPU and disk"
      )
      const relay = yield* relayOf(target)
      const current = yield* promiseEffect(() =>
        requiredRelayInstance(relay, target.id)
      )
      const limits = yield* asked(
        resourceLimitsSchema,
        resolveResourceLimits(current.pendingLimits ?? current.limits, patch),
        "A game server's limits can't be that"
      )
      const instance = yield* askRelay(
        relay,
        "instance.limits.write",
        { id: target.id, kind: "instance", limits },
        relayInstanceSchema.parse,
        asker,
        240_000
      )
      yield* serverChanged(relay, instance)
      return answered(relay, instance)
    }),
  }),

  rename: resourceVerb({
    doing: "Renaming this game server",
    permission: () => "instance.configuration.write",
    lock: { part: "name" },
    run: Effect.fnUntraced(function* (asker, target, input) {
      const { name } = yield* asked(
        nameSchema,
        input,
        `A game server's name is 1 to ${MAXIMUM_INSTANCE_NAME_LENGTH} characters`
      )
      const relay = yield* relayOf(target)
      const instance = yield* askRelay(
        relay,
        "instance.rename",
        { instanceId: target.id, name },
        relayInstanceSchema.parse,
        asker
      )
      yield* updateInstanceSourceNameEffect(relay.id, instance)
      yield* serverChanged(relay, instance)
      return answered(relay, instance)
    }),
  }),

  // Its name is the one its pages show: its Relay's, or the last Hearth
  // saw once its Relay lists it no more. A final backup is taken whenever
  // it's asked, and takes backing it up.
  delete: Effect.fnUntraced(function* (asker, target, input) {
    yield* withoutVolumes(input, instanceNouns.server)
    const relay = yield* relayOf(target)
    // Deletion weighs delete and backup authority; resolve the grants once.
    const authorization = yield* promiseEffect(() =>
      resolveScopeAuthorization({
        scope: instanceScope(relay.id, target.id),
        user: asker.person,
      })
    )
    yield* Effect.try({
      try: () => authorization.require("instance.delete"),
      catch: (denied) => denied,
    })
    yield* requireDeleteConfirmationEffect({
      confirmation: input.confirmation,
      name: yield* instanceDeletionNameEffect(relay, target.id),
      password: input.password,
      user: asker.person,
    })
    if (input.createBackup) {
      yield* Effect.try({
        try: () => authorization.require("backup.create"),
        catch: (denied) => denied,
      })
    }
    return { finalBackup: input.createBackup, storageId: input.storageId }
  }),
} satisfies InstanceVerbs<"server">
