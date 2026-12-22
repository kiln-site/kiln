import { createServerFn } from "@tanstack/react-start"
import { instanceIdSchema } from "@workspace/contracts/instance-id"
import { z } from "zod"

import { uptimeSettingsSchema } from "@/lib/uptime"
import { runOperationPromise } from "@/operations/operation"
import { requireEligibleResourceUser } from "@/server/auth"

/** How reachable the signed-in person's Apps are, or one of them. */
export const getUptime = createServerFn({ method: "GET" })
  .validator(z.strictObject({ appId: instanceIdSchema.optional() }))
  .handler(async ({ data }) => {
    const user = await requireEligibleResourceUser()
    const { listUptimeHandler } = await import("@/server/uptime.server")
    return listUptimeHandler(user, data.appId)
  })

/** Changes how one App's uptime is checked, or stops checking it. */
export const saveUptimeSettings = createServerFn({ method: "POST" })
  .validator(
    z.strictObject({
      appId: instanceIdSchema,
      relayId: z.string().min(1).max(120),
      settings: uptimeSettingsSchema,
    })
  )
  .handler(async ({ data }) => {
    const user = await requireEligibleResourceUser()
    const { changeUptimeSettings } = await import("@/server/uptime.server")
    await runOperationPromise(changeUptimeSettings, data, { user })
  })
