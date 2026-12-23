import { createServerFn } from "@tanstack/react-start"
import {
  relayIdSchema,
  relayWorkWaitBeforeSchema,
  type RelayWorkWait,
} from "@workspace/contracts"
import { Effect } from "effect"
import { z } from "zod"

import { runAppEffect } from "@/effect/runtime"
import { isPlatformAdmin, listUserGrants } from "@/lib/access-control"
import { grantHasPermission } from "@/lib/permissions"
import { runOperationPromise } from "@/operations/operation"
import { requireEligibleResourceUser } from "@/server/auth"
import {
  endRelayWaitOperation,
  relayWorkWaitEffect,
} from "@/server/relay-work.server"

/** What restarting some Relays would cut off, and the wait for it. */
export type RelaysWork = {
  readonly deployments: number
  readonly restores: number
  /** Whether one hasn't said, so it may do more than this. */
  readonly unread: boolean
  /** The longest an update or a restart started now waits for it. */
  readonly waitMs: number
  /** What waits already, when one Relay is asked about. */
  readonly wait: RelayWorkWait | null
}

const relaysSchema = z.object({
  relayIds: z.array(relayIdSchema).min(1).max(500),
})

// Read from what each Relay last reported, without asking it, so a dialog
// can poll it. Relays the person can't update or restart are left out.
export const getRelaysWork = createServerFn({ method: "GET" })
  .validator(relaysSchema)
  .handler(async ({ data }): Promise<RelaysWork> => {
    const user = await requireEligibleResourceUser()
    const grants = isPlatformAdmin(user) ? null : await listUserGrants(user.id)
    const { relayWork } = await import("@/lib/relay-connection")
    const reported = [...new Set(data.relayIds)]
      .filter(
        (relayId) =>
          grants === null ||
          grants.some(
            (grant) =>
              grant.resourceType === "relay" &&
              grant.relayId === relayId &&
              (grantHasPermission(grant, "relay.update") ||
                grantHasPermission(grant, "relay.terminal"))
          )
      )
      .map((relayId) => ({ relayId, work: relayWork(relayId) }))
    const busy = reported.flatMap(({ relayId, work }) =>
      work && (work.deployments + work.restores > 0 || work.wait)
        ? [{ relayId, work }]
        : []
    )
    const waits = await runAppEffect(
      "relay.work.read",
      Effect.forEach(
        busy,
        ({ relayId, work }) => relayWorkWaitEffect(relayId, work),
        { concurrency: 8 }
      )
    )
    return {
      deployments: busy.reduce((sum, { work }) => sum + work.deployments, 0),
      restores: busy.reduce((sum, { work }) => sum + work.restores, 0),
      unread: reported.some(({ work }) => work === null),
      wait: data.relayIds.length === 1 ? (busy[0]?.work.wait ?? null) : null,
      waitMs: Math.max(0, ...waits),
    }
  })

const endWaitSchema = z.object({
  /** What waits. */
  before: relayWorkWaitBeforeSchema,
  /** The account password, which a restart of the host takes. */
  password: z.string().max(128).optional(),
  relayId: relayIdSchema,
})

export const endRelayWait = createServerFn({ method: "POST" })
  .validator(endWaitSchema)
  .handler(async ({ data }) =>
    runOperationPromise(endRelayWaitOperation, data, {
      user: await requireEligibleResourceUser(),
    })
  )
