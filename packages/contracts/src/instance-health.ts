import { z } from "zod"

import { resourceTypeSchema } from "./instance-kind.js"
import {
  formatRelayInstanceStateReason,
  type RelayInstanceStateReason,
} from "./instance-state-reason.js"

/**
 * Whether an instance is working, the same for every kind (docs/health.md).
 * An App's and a database's comes from their containers' health checks, for
 * as long as they run; a game server's from its ready check, which says
 * when a start has finished, and its process after that.
 */

export const instanceHealthStates = [
  /** Running, and passing its check if it has one. */
  "healthy",
  /** Not settled: starting, deploying, or just restarted. */
  "starting",
  /** Running, and failing its health check. */
  "unhealthy",
  /** Not running, and nobody stopped it. */
  "down",
  /** Stopped by someone, or by its own process ending well. */
  "stopped",
] as const
export type InstanceHealthState = (typeof instanceHealthStates)[number]

export const instanceHealthSchema = z.object({
  id: z.string().min(1).max(64),
  /** What is wrong, in a line, when something is. */
  reason: z.string().min(1).max(280).nullable(),
  /** Which of an App's services it is about, when it has several. */
  service: z.string().min(1).max(120).nullable(),
  state: z.enum(instanceHealthStates),
  type: resourceTypeSchema,
})
export type InstanceHealth = z.infer<typeof instanceHealthSchema>

/** A game server's health, from what its Relay reports of it. */
export function gameServerHealth(server: {
  desiredState: string
  id: string
  observedState: string
  provisioning?: unknown
  stateReason: RelayInstanceStateReason | null
}): InstanceHealth {
  const health = (
    state: InstanceHealthState,
    reason: string | null = null
  ): InstanceHealth => ({
    id: server.id,
    reason,
    service: null,
    state,
    type: "instance",
  })
  if (server.provisioning) return health("starting")
  switch (server.observedState) {
    case "running":
      return health("healthy")
    case "stopped":
      return health("stopped")
    case "failed": {
      // Someone asked it to stop, and it ended badly doing so.
      if (server.desiredState === "stopped") return health("stopped")
      const { stateReason } = server
      return health(
        stateReason?.code === "health_check_failed" ? "unhealthy" : "down",
        stateReason
          ? formatRelayInstanceStateReason(stateReason).slice(0, 280)
          : null
      )
    }
    default:
      return health("starting")
  }
}
