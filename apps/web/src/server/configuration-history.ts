import { createServerFn } from "@tanstack/react-start"
import { instanceIdSchema, resourceKinds } from "@workspace/contracts"
import { z } from "zod"
import { runAppEffect } from "@/effect/runtime"
import { historySection } from "@/lib/configuration-history"
import { runOperationPromise } from "@/operations/operation"
import { requireEligibleResourceUser } from "./auth"
import {
  checkpointVersion,
  compareVersions,
  historyAccess,
  readHistory,
  restoreFields,
} from "./configuration-history.server"

const target = z.strictObject({
  id: instanceIdSchema,
  relayId: instanceIdSchema,
  kind: z.enum([...resourceKinds, "relay"]),
  section: historySection,
})
const version = z.number().int().min(0).max(4294967295)

export const getConfigurationHistory = createServerFn({ method: "GET" })
  .validator(target.extend({ before: version.optional() }))
  .handler(async ({ data }) =>
    readHistory(await requireEligibleResourceUser(), data, data.before)
  )

export const compareConfiguration = createServerFn({ method: "GET" })
  .validator(target.extend({ version, against: version.optional() }))
  .handler(async ({ data }) => {
    const user = await requireEligibleResourceUser()
    await historyAccess(user, data)
    return runAppEffect(
      "history.compare",
      compareVersions(data, data.version, data.against)
    )
  })

export const restoreConfiguration = createServerFn({ method: "POST" })
  .validator(
    target.extend({
      version,
      head: version,
      paths: z.array(z.string().max(128)).min(1).max(128),
    })
  )
  .handler(async ({ data }) =>
    restoreFields(
      await requireEligibleResourceUser(),
      data,
      data.version,
      data.head,
      data.paths
    )
  )

export const nameCheckpoint = createServerFn({ method: "POST" })
  .validator(
    target.extend({
      version: version.min(1),
      name: z.string().trim().min(1).max(80),
    })
  )
  .handler(async ({ data }) =>
    runOperationPromise(checkpointVersion, data, {
      user: await requireEligibleResourceUser(),
    })
  )
