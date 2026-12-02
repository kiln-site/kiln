import {
  instanceNouns,
  instancePowerPermission,
  relayControlDeadlineMs,
  tunnelSchema,
  type AccessPermission,
  type RelayPowerAction,
} from "@workspace/contracts"
import { Effect } from "effect"

import { ResourceNotFoundError } from "@/effect/errors"
import { promiseEffect } from "@/effect/promise"
import type { AppServices } from "@/effect/runtime"
import { publishRealtimeChange } from "@/lib/realtime-source.server"
import { relayRpc } from "@/lib/relay-connection"
import { asGatewayDeployment } from "@/lib/server-deployments.server"
import { tunnelKey } from "@/lib/tunnel-lanes"
import { exclusive, partKey } from "@/operations/lanes"
import {
  loadTunnelRecordEffect,
  requireGatewayPermission,
  requireTunnelGateways,
  type GatewayRecord,
} from "@/server/tunnel-access.server"
import type { Asker } from "@/operations/operation"

import {
  askRelay,
  relayOf,
  type InstanceVerbs,
  type Located,
  type Prepared,
} from "./kind.server"

// What every kind of instance has, for a tunnel: power over its gateways'
// containers, and deploying them again. A tunnel's act on every gateway of
// it the person may change, one after another; a gateway's on that one. A
// gateway is authorized as its tunnel's owner may, or as a grant on its
// Relay reaches everything there (`requireGatewayPermission`). On its Relay
// a gateway is still called a tunnel, which is what these requests name.

/** A gateway: power, deploying it again, and anything else that changes it. */
const gatewayKey = (id: string) => `gateway:${id}`

/** Every gateway of a tunnel at once. */
const tunnelGatewaysKey = (id: string) => partKey(tunnelKey(id), "gateways")

/** What a change to every gateway did on each, in the tunnel's order. */
export interface GatewayOutcome {
  error: string | null
  gatewayId: string
  relayId: string
}

const powerGateway = Effect.fnUntraced(function* (
  asker: Asker,
  gateway: GatewayRecord,
  action: RelayPowerAction
) {
  const relay = yield* relayOf(gateway)
  return yield* askRelay(
    relay,
    "instance.action",
    { action, id: gateway.id, kind: "tunnel" },
    tunnelSchema.parse,
    asker
  )
})

// Both its images pulled anew.
const deployGateway = Effect.fnUntraced(function* (
  asker: Asker,
  gateway: GatewayRecord
) {
  const relay = yield* relayOf(gateway)
  const deployed = yield* promiseEffect(() =>
    asGatewayDeployment(
      {
        gatewayId: gateway.id,
        relayId: relay.id,
        userId: asker.person.id,
      },
      (deploymentId) =>
        relayRpc(
          relay,
          "instance.deploy",
          { deploymentId, id: gateway.id, kind: "tunnel" },
          relayControlDeadlineMs("instance.deploy"),
          asker.subject
        )
    )
  )
  return tunnelSchema.parse(deployed)
})

// Tunnels show on the Tunnels page, which reads them all at once.
const tunnelChanged = Effect.sync(() =>
  publishRealtimeChange({
    audience: { kind: "platform-admins" },
    topics: ["tailscale"],
    type: "hearth.invalidate",
  })
)

// One gateway's change: it holds the gateway. The gateway Hearth keeps must
// be on the Relay the directory holds its ID for; one that isn't is no
// gateway to change, rather than one reached through another Relay.
const onGateway = <A>(
  asker: Asker,
  target: Located<"gateway">,
  permission: AccessPermission,
  doing: string,
  change: (gateway: GatewayRecord) => Effect.Effect<A, unknown, AppServices>
): Effect.Effect<
  Prepared<{ gateway: A; kind: "gateway" }>,
  unknown,
  AppServices
> =>
  promiseEffect(() =>
    requireGatewayPermission(asker.person, target.id, permission)
  ).pipe(
    Effect.filterOrFail(
      (gateway) => gateway.relayId === target.relayId,
      () =>
        ResourceNotFoundError.make({
          message: "Gateway not found",
          resource: "gateway",
        })
    ),
    Effect.map((gateway) => ({
      doing,
      locks: [exclusive(gatewayKey(gateway.id))],
      run: change(gateway).pipe(
        Effect.map((changed) => ({
          gateway: changed,
          kind: "gateway" as const,
        })),
        Effect.ensuring(tunnelChanged)
      ),
    }))
  )

// A change to every gateway of a tunnel the person may change. It names
// the gateways it found, so it holds each one's lane as well as the
// tunnel's and can't overlap a change to one; one made since waits for the
// next change. One gateway failing doesn't stop the rest: each says how it
// went.
const acrossGateways = (
  asker: Asker,
  tunnelId: string,
  permission: AccessPermission,
  doing: string,
  change: (
    gateway: GatewayRecord
  ) => Effect.Effect<unknown, unknown, AppServices>
): Effect.Effect<
  Prepared<{ kind: "tunnel"; outcomes: Array<GatewayOutcome> }>,
  unknown,
  AppServices
> =>
  // Its ID outlives it in the directory: one deleted since is no tunnel
  // to change, rather than one with no gateways.
  loadTunnelRecordEffect(tunnelId).pipe(
    Effect.filterOrFail(
      (tunnel) => tunnel !== null,
      () =>
        ResourceNotFoundError.make({
          message: "Tunnel not found",
          resource: "tunnel",
        })
    ),
    Effect.andThen(
      promiseEffect(() =>
        requireTunnelGateways(asker.person, tunnelId, permission)
      )
    ),
    Effect.map((gateways) => ({
      doing,
      locks: [
        exclusive(tunnelGatewaysKey(tunnelId)),
        ...gateways.map(({ id }) => exclusive(gatewayKey(id))),
      ],
      run: Effect.forEach(gateways, (gateway) =>
        change(gateway).pipe(
          Effect.match({
            onFailure: (cause) =>
              cause instanceof Error ? cause.message : String(cause),
            onSuccess: () => null,
          }),
          Effect.map((error): GatewayOutcome => ({
            error,
            gatewayId: gateway.id,
            relayId: gateway.relayId,
          }))
        )
      ).pipe(
        Effect.map((outcomes) => ({ kind: "tunnel" as const, outcomes })),
        Effect.ensuring(tunnelChanged)
      ),
    }))
  )

export const gateways = {
  kind: "gateway",
  noun: "gateway",
  power: (asker, target, { action }) =>
    onGateway(
      asker,
      target,
      instancePowerPermission(action),
      "Changing this gateway's power",
      (gateway) => powerGateway(asker, gateway, action)
    ),
  deploy: (asker, target) =>
    onGateway(
      asker,
      target,
      "instance.deploy",
      "Deploying this gateway again",
      (gateway) => deployGateway(asker, gateway)
    ),
} satisfies InstanceVerbs<"gateway">

export const tunnels = {
  kind: "tunnel",
  noun: instanceNouns.tunnel,
  power: (asker, target, { action }) =>
    acrossGateways(
      asker,
      target.id,
      instancePowerPermission(action),
      "Changing this tunnel's power",
      (gateway) => powerGateway(asker, gateway, action)
    ),
  // One after another, so its names keep answering through the rest.
  deploy: (asker, target) =>
    acrossGateways(
      asker,
      target.id,
      "instance.deploy",
      "Deploying this tunnel's gateways again",
      (gateway) => deployGateway(asker, gateway)
    ),
} satisfies InstanceVerbs<"tunnel">
