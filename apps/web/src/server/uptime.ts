import { createServerFn } from "@tanstack/react-start"
import { instanceIdSchema } from "@workspace/contracts/instance-id"
import { z } from "zod"

import { uptimePreferencesSchema, uptimeSettingsSchema } from "@/lib/uptime"
import { runOperationPromise } from "@/operations/operation"
import { requireEligibleResourceUser } from "@/server/auth"

/** How reachable the signed-in person's Apps and Relays are, or one of them. */
export const getUptime = createServerFn({ method: "GET" })
  .validator(z.strictObject({ instanceId: instanceIdSchema.optional() }))
  .handler(async ({ data }) => {
    const user = await requireEligibleResourceUser()
    const { listUptimeHandler } = await import("@/server/uptime.server")
    return listUptimeHandler(user, data.instanceId)
  })

/** Changes some of how one App's uptime is checked, or stops checking it. */
export const saveUptimeSettings = createServerFn({ method: "POST" })
  .validator(
    z.strictObject({
      appId: instanceIdSchema,
      relayId: z.string().min(1).max(120),
      settings: uptimeSettingsSchema.partial(),
    })
  )
  .handler(async ({ data }) => {
    const user = await requireEligibleResourceUser()
    const { changeUptimeSettings } = await import("@/server/uptime.server")
    await runOperationPromise(changeUptimeSettings, data, { user })
  })

/** How the signed-in person wants the Apps they own checked. */
export const getUptimePreferences = createServerFn({ method: "GET" }).handler(
  async () => {
    const user = await requireEligibleResourceUser()
    const [{ runAppEffect }, { uptimePreferencesEffect }] = await Promise.all([
      import("@/effect/runtime"),
      import("@/effect/uptime"),
    ])
    return runAppEffect("uptime.preferences", uptimePreferencesEffect(user.id))
  }
)

export const saveUptimePreferences = createServerFn({ method: "POST" })
  .validator(uptimePreferencesSchema.partial())
  .handler(async ({ data }) => {
    const user = await requireEligibleResourceUser()
    const { changeUptimePreferences } = await import("@/server/uptime.server")
    await runOperationPromise(changeUptimePreferences, data, { user })
  })
