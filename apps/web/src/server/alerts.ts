import { createServerFn } from "@tanstack/react-start"
import { z } from "zod"

import { listAlertsEffect } from "@/effect/alerts"
import { runAppEffect } from "@/effect/runtime"
import { requireEligibleResourceUser } from "@/server/auth"

/** The alerts the signed-in person can see, newest first. */
export const getAlerts = createServerFn({ method: "GET" })
  .validator(
    z.strictObject({
      before: z
        .strictObject({
          alertId: z.uuid(),
          openedAt: z.number().int().positive(),
        })
        .optional(),
      scope: z.enum(["instance", "kiln"]).optional(),
      state: z.enum(["open", "resolved"]),
    })
  )
  .handler(async ({ data }) =>
    runAppEffect(
      "alerts.list",
      listAlertsEffect(await requireEligibleResourceUser(), data)
    )
  )
