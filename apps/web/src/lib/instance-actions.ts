import type {
  appServiceLimitsSchema,
  RelayPowerAction,
  ResourceLimitsInput,
} from "@workspace/contracts"
import type { z } from "zod"

import type {
  InstanceDeployAnswer,
  InstanceLimitsAnswer,
  InstancePowerAnswer,
  InstanceRenameAnswer,
} from "@/lib/instance-verbs/registry.server"
import {
  deployInstance,
  powerInstance,
  renameInstance,
  saveInstanceLimits,
} from "@/server/instances"

// What every instance can be asked to do, from a page. Each is one server
// function for every kind, which finds the instance by its ID alone and
// answers under its kind. A page knows which kind it shows, so it says so
// here and gets that kind's answer; the two disagreeing is a bug, and fails
// rather than hand a page another kind's.

type AppServiceLimits = z.infer<typeof appServiceLimitsSchema>

type OfKind<Answer, Kind> = Extract<Answer, { readonly kind: Kind }>

function ofKind<Answer extends { readonly kind: string }, Kind extends string>(
  answer: Answer,
  kind: Kind
): OfKind<Answer, Kind> {
  if (answer.kind !== kind) {
    throw new Error(`Expected a ${kind}, but this is a ${answer.kind}`)
  }
  return answer as OfKind<Answer, Kind>
}

/** Starts, stops, restarts or kills an instance. */
export async function changeInstancePower<
  Kind extends InstancePowerAnswer["kind"],
>(kind: Kind, id: string, action: RelayPowerAction) {
  return ofKind(await powerInstance({ data: { action, id } }), kind)
}

/** Deploys an instance again as it is set up. */
export async function deployInstanceAgain<
  Kind extends InstanceDeployAnswer["kind"],
>(kind: Kind, id: string, options: { noCache?: boolean } = {}) {
  return ofKind(
    await deployInstance({
      data: { id, ...(options.noCache && { noCache: true }) },
    }),
    kind
  )
}

/**
 * Changes an instance's limits: a game server's or a database's own, or
 * each of an App's services'.
 */
export async function changeInstanceLimits<
  Kind extends InstanceLimitsAnswer["kind"],
>(
  kind: Kind,
  id: string,
  limits: Kind extends "app"
    ? { serviceLimits: AppServiceLimits }
    : { limits: ResourceLimitsInput }
) {
  return ofKind(await saveInstanceLimits({ data: { id, ...limits } }), kind)
}

/** Renames an instance. */
export async function renameInstanceTo<
  Kind extends InstanceRenameAnswer["kind"],
>(kind: Kind, id: string, name: string) {
  return ofKind(await renameInstance({ data: { id, name } }), kind)
}
