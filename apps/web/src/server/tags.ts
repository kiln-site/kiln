import { createServerFn } from "@tanstack/react-start"
import { runAppEffect } from "@/effect/runtime"
import { tagChange } from "@/lib/tags"
import { runOperationPromise } from "@/operations/operation"
import { requireEligibleResourceUser } from "@/server/auth"
import { instanceIdSchema, resourceKinds } from "@workspace/contracts"
import { z } from "zod"
import {
  changeTags,
  listCreationTags,
  listTagEffects,
  listTags,
} from "@/server/tags.server"

export const getTags = createServerFn({ method: "GET" }).handler(async () =>
  runAppEffect("tags.list", listTags(await requireEligibleResourceUser()))
)
export const getTagEffects = createServerFn({ method: "GET" }).handler(
  async () =>
    runAppEffect(
      "tags.effects",
      listTagEffects(await requireEligibleResourceUser())
    )
)
export const updateTags = createServerFn({ method: "POST" })
  .validator(tagChange)
  .handler(async ({ data }) =>
    runOperationPromise(changeTags, data, {
      user: await requireEligibleResourceUser(),
    })
  )
export const getCreationTags = createServerFn({ method: "GET" })
  .validator(
    z.object({ kind: z.enum(resourceKinds), relayId: instanceIdSchema })
  )
  .handler(async ({ data }) =>
    runAppEffect(
      "tags.creation",
      listCreationTags(await requireEligibleResourceUser(), data)
    )
  )
