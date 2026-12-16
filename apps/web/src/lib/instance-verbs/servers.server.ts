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
  type AccessPermission,
  type RelayInstance,
} from "@workspace/contracts"
import { stageRevision } from "@/lib/configuration-revisions.server"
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
  addServerPort,
  portAddress,
  readServerPorts,
  removeServerPort,
  updateServerPort,
  type PortChange,
  type ServerPort,
} from "@/server/instance-ports.server"

import {
  askRelay,
  asked,
  relayOf,
  resourceVerb,
  withoutVolumes,
  type InstancePort,
  type InstanceVerbs,
  type Located,
  type PortAddInput,
  type PortRemoveInput,
  type PortUpdateInput,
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

// One of its ports as every kind's are listed, with where players reach it.
const listed = (
  publicHost: string | null | undefined,
  port: ServerPort
): InstancePort => ({ ...port, address: portAddress(publicHost, port) })

// A port change's answer: the server as the change left it, the port, and
// whether it restarts or is left to restart.
const portAnswer = ({ port, server, ...change }: PortChange) => ({
  kind: "server" as const,
  server,
  port: port && listed(server.publicHost, port),
  ...change,
})

// Every change of its ports holds them, and its DNS: a new public port
// moves its domains' address. Choosing a public port takes the permission
// that does, as the page's dialog's.
const changingPorts = {
  doing: "Changing this game server's ports",
  lock: { part: "ports" },
  alsoLocks: (target: Located<"server">) => [
    exclusive(
      dnsKey({
        relayId: target.relayId,
        resourceId: target.id,
        resourceType: "instance",
      })
    ),
  ],
} as const

const choosingPublicPort = (input: {
  readonly externalPort?: number | undefined
}): AccessPermission =>
  input.externalPort === undefined
    ? "instance.network.write"
    : "instance.network.public-port.write"

// Moving its game port to another public port takes choosing one, whether
// it's asked for or already reserved for it.
const movingPublicPort = (input: PortUpdateInput): AccessPermission =>
  input.lease === undefined
    ? choosingPublicPort(input)
    : "instance.network.public-port.write"

const located = (target: Located<"server">) => ({
  instanceId: target.id,
  relayId: target.relayId,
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
      const revision = yield* stageRevision(
        asker,
        target,
        "limits",
        current.pendingLimits ?? current.limits,
        limits,
        input.restore
      )
      const instance = yield* askRelay(
        relay,
        "instance.limits.write",
        { id: target.id, kind: "instance", limits },
        relayInstanceSchema.parse,
        asker,
        240_000
      )
      yield* revision.confirm
      yield* serverChanged(relay, instance)
      return { ...answered(relay, instance), changed: revision.changed }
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
      const current = yield* promiseEffect(() =>
        requiredRelayInstance(relay, target.id)
      )
      const revision = yield* stageRevision(
        asker,
        target,
        "name",
        { name: current.name },
        { name },
        input.restore
      )
      const instance = yield* askRelay(
        relay,
        "instance.rename",
        { instanceId: target.id, name },
        relayInstanceSchema.parse,
        asker
      )
      yield* revision.confirm
      yield* updateInstanceSourceNameEffect(relay.id, instance)
      yield* serverChanged(relay, instance)
      return { ...answered(relay, instance), changed: revision.changed }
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
      instance: target,
      credentialId: input.credentialId,
      finalBackup: input.createBackup,
      headers: input.headers,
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

  // As its Network page lists them, for someone who may read its network.
  ports: Effect.fnUntraced(function* (asker, target) {
    const read = yield* readServerPorts(asker.person, {
      id: target.id,
      relayId: target.relayId,
    })
    return {
      ports: read.ports.map((port) => listed(read.publicHost, port)),
    }
  }),

  // Its ports are read once their lane is held, so a port someone else
  // saved meanwhile is kept (`server/instance-ports.server.ts`). TCP unless
  // asked, as the page's dialog starts. A public port its dialog already
  // reserved took choosing one to reserve, if it was chosen.
  addPort: resourceVerb({
    ...changingPorts,
    permission: (input: PortAddInput) => choosingPublicPort(input),
    run: (asker, target, input) =>
      promiseEffect(() =>
        addServerPort(
          asker.person,
          {
            ...located(target),
            internalPort: input.internalPort,
            // Refused as the page's form refuses a port without one.
            name: input.name ?? "",
            protocol: input.protocol ?? "tcp",
            ...(input.externalPort === undefined
              ? {}
              : { externalPort: input.externalPort }),
            ...(input.lease === undefined ? {} : { lease: input.lease }),
          },
          asker.subject
        )
      ).pipe(Effect.map(portAnswer)),
  }),

  updatePort: resourceVerb({
    ...changingPorts,
    permission: movingPublicPort,
    run: (asker, target, input) =>
      promiseEffect(() =>
        updateServerPort(
          asker.person,
          { ...input, ...located(target) },
          asker.subject
        )
      ).pipe(Effect.map(portAnswer)),
  }),

  // Removing one chooses no public port.
  removePort: resourceVerb({
    ...changingPorts,
    permission: (_input: PortRemoveInput): AccessPermission =>
      "instance.network.write",
    run: (asker, target, input) =>
      promiseEffect(() =>
        removeServerPort(
          { ...located(target), port: input.port },
          asker.subject
        )
      ).pipe(Effect.map(portAnswer)),
  }),
} satisfies InstanceVerbs<"server">
