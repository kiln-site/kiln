import { createServerFn } from "@tanstack/react-start"

import { activityPageQuerySchema } from "@/lib/activity-query"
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

export const getActivityPeople = createServerFn({ method: "GET" }).handler(
  async () => readActivityPeople(await requireEligibleResourceUser())
)
