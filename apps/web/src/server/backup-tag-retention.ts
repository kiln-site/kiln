import { createServerFn } from "@tanstack/react-start"
import { z } from "zod"
import { Effect } from "effect"
import { runAppEffect } from "@/effect/runtime"
import {
  platformAdministrator,
  runOperationPromise,
} from "@/operations/operation"
import { requireEligibleResourceUser } from "@/server/auth"
import {
  listTagRetention,
  setTagRetention,
} from "./backup-tag-retention.server"

export const getTagRetention = createServerFn({ method: "GET" }).handler(
  async () =>
    runAppEffect(
      "backup.tagRetention",
      platformAdministrator(await requireEligibleResourceUser()).pipe(
        Effect.flatMap(() => listTagRetention())
      )
    )
)
export const updateTagRetention = createServerFn({ method: "POST" })
  .validator(
    z.strictObject({
      id: z.uuid(),
      days: z.number().int().min(1).max(36500).nullable(),
    })
  )
  .handler(async ({ data }) =>
    runOperationPromise(setTagRetention, data, {
      user: await requireEligibleResourceUser(),
    })
  )
