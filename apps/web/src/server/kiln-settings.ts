import { createServerFn } from "@tanstack/react-start"
import { kilnSettingWriteSchema } from "@workspace/contracts"
import { z } from "zod"

import type {
  KilnSettingsSent,
  KilnSettingState,
} from "@/server/kiln-settings.server"

// Kiln's Settings page, for its platform administrators; see
// `kiln-settings.server.ts`.

export type { KilnSettingsSent, KilnSettingState }

export const getKilnSettings = createServerFn({ method: "GET" }).handler(
  async (): Promise<Array<KilnSettingState>> => {
    const { kilnSettingStates } = await import("@/server/kiln-settings.server")
    return kilnSettingStates()
  }
)

export const getKilnInstallationId = createServerFn({ method: "GET" }).handler(
  async (): Promise<string> => {
    const { installationId } = await import("@/server/kiln-settings.server")
    return installationId()
  }
)

export const saveKilnSetting = createServerFn({ method: "POST" })
  .validator(kilnSettingWriteSchema)
  .handler(async ({ data }): Promise<KilnSettingsSent> => {
    const { saveKilnSetting: save } =
      await import("@/server/kiln-settings.server")
    return save(data)
  })

export const syncKilnSetting = createServerFn({ method: "POST" })
  .validator(z.object({ name: z.string().min(1).max(120) }))
  .handler(async ({ data }): Promise<KilnSettingsSent> => {
    const { syncKilnSetting: sync } =
      await import("@/server/kiln-settings.server")
    return sync(data.name)
  })
