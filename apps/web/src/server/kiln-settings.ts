import { createServerFn } from "@tanstack/react-start"
import { relayIdSchema } from "@workspace/contracts"
import { z } from "zod"

import type {
  KilnSettingsView,
  KilnSettingWriteResult,
} from "@/server/kiln-settings.server"

// Kiln's Settings page: every setting Hearth and its Relays read from their
// environment, saved in Kiln in their place (docs/kiln-settings.md).

const targetSchema = z.discriminatedUnion("scope", [
  z.strictObject({ scope: z.literal("hearth") }),
  z.strictObject({ scope: z.literal("relays") }),
  z.strictObject({ scope: z.literal("relay"), relayId: relayIdSchema }),
])

export const getKilnSettings = createServerFn({ method: "GET" })
  .validator(targetSchema)
  .handler(async ({ data }): Promise<KilnSettingsView> => {
    const [
      { requirePlatformAdministrator },
      { readKilnSettings },
      { runAppEffect },
    ] = await Promise.all([
      import("@/server/platform-access.server"),
      import("@/server/kiln-settings.server"),
      import("@/effect/runtime"),
    ])
    await requirePlatformAdministrator()
    return runAppEffect("kilnSettings.read", readKilnSettings(data))
  })

export const saveKilnSetting = createServerFn({ method: "POST" })
  .validator(
    z.strictObject({
      target: targetSchema,
      name: z.string().min(1).max(128),
      value: z.string().max(4_096).nullable(),
    })
  )
  .handler(async ({ data }): Promise<KilnSettingWriteResult> => {
    const [
      { writeKilnSetting },
      { runOperationPromise },
      { requireEligibleResourceUser },
    ] = await Promise.all([
      import("@/server/kiln-settings.server"),
      import("@/operations/operation"),
      import("@/server/auth"),
    ])
    return runOperationPromise(writeKilnSetting, data, {
      user: await requireEligibleResourceUser(),
    })
  })
