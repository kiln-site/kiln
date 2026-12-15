import type { Effect } from "effect"

import type { InstanceLocation } from "@/effect/instance-ids"

import { apps } from "./apps.server"
import { databases } from "./databases.server"
import type { InstanceVerbs } from "./kind.server"
import { servers } from "./servers.server"
import { gateways, tunnels } from "./tunnels.server"

/**
 * Every kind's verbs. A Relay has none here yet: it can only be restarted,
 * its deployments are its updates, and both are its own (`server/relays.ts`).
 */
export const instanceVerbs = {
  app: apps,
  database: databases,
  gateway: gateways,
  server: servers,
  tunnel: tunnels,
} as const

type VerbKind = keyof typeof instanceVerbs

/** A kind's verbs, or none for a kind that has none. */
export const verbsOf = (
  kind: InstanceLocation["kind"]
): InstanceVerbs<InstanceLocation["kind"]> | null =>
  kind in instanceVerbs
    ? (instanceVerbs[kind as VerbKind] as InstanceVerbs<
        InstanceLocation["kind"]
      >)
    : null

// What each verb answers with, by kind: the instance as it is now, as far
// as whoever changed it may see it.
type AnswerOf<
  Name extends
    | "power"
    | "deploy"
    | "limits"
    | "rename"
    | "addPort"
    | "updatePort"
    | "removePort",
> = {
  [Kind in VerbKind]: (typeof instanceVerbs)[Kind] extends Record<
    Name,
    (
      ...asked: ReadonlyArray<never>
    ) => Effect.Effect<
      { readonly run: Effect.Effect<infer Answer, unknown, unknown> },
      unknown,
      unknown
    >
  >
    ? Answer
    : never
}[VerbKind]

export type InstancePowerAnswer = AnswerOf<"power">
export type InstanceDeployAnswer = AnswerOf<"deploy">
export type InstanceLimitsAnswer = AnswerOf<"limits">
export type InstanceRenameAnswer = AnswerOf<"rename">
/** One port added, changed or removed: the same answer for each. */
export type InstancePortAnswer =
  | AnswerOf<"addPort">
  | AnswerOf<"updatePort">
  | AnswerOf<"removePort">
