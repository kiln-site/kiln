import { createServerFn } from "@tanstack/react-start"

import {
  activityPageQuerySchema,
  activityRangeSchema,
} from "@/lib/activity-query"
import {
  getActivityPage as readActivityPage,
  getActivityPeople as readActivityPeople,
} from "@/server/activity-data.server"
import { requireEligibleResourceUser } from "@/server/auth"

export type { ActivityEntry, ActivityPage } from "@/server/activity-data.server"

export const getActivityPage = createServerFn({ method: "GET" })
  .validator(activityPageQuerySchema)
  .handler(async ({ data }) => {
    const user = await requireEligibleResourceUser()
    return readActivityPage(user, data)
  })

export const getActivityPeople = createServerFn({ method: "GET" })
  .validator(activityRangeSchema)
  .handler(async ({ data }) =>
    readActivityPeople(await requireEligibleResourceUser(), data)
  )
