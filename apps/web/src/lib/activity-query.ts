import { z } from "zod"

import {
  activityInstantSchema,
  activityScopeKinds,
  activitySources,
  activityTypes,
} from "@/lib/activity"
import type { ActivityPage } from "@/server/activity"

export const activitySearchMaxLength = 160

/** What Activity can be narrowed to, in its URL and in a read of it. */
export const activityFilterShape = {
  app: z.string().max(64).optional(),
  configuration: z.boolean().optional(),
  database: z.string().max(64).optional(),
  from: activityInstantSchema.optional(),
  q: z.string().max(activitySearchMaxLength).optional(),
  relay: z.string().max(64).optional(),
  /** Every instance of one kind, from the scope picker's kind groups. */
  scope: z.enum(activityScopeKinds).optional(),
  server: z.string().max(64).optional(),
  source: z.enum(activitySources).optional(),
  to: activityInstantSchema.optional(),
  type: z.enum(activityTypes).optional(),
  user: z.string().max(64).optional(),
}

const activityFiltersSchema = z.object(activityFilterShape)
export type ActivityFilters = z.infer<typeof activityFiltersSchema>

export type ActivityRange = Pick<ActivityFilters, "from" | "to">

export function activityRangeIsOrdered({ from, to }: ActivityRange): boolean {
  return (
    from === undefined || to === undefined || Date.parse(from) <= Date.parse(to)
  )
}

const unorderedRange = "Activity start must be before its end"

export const activityRangeSchema = z
  .strictObject({
    from: activityFilterShape.from,
    to: activityFilterShape.to,
  })
  .refine(activityRangeIsOrdered, unorderedRange)

/** One page of Activity, newest first, from where the page before it ended. */
export const activityPageQuerySchema = z
  .strictObject({
    ...activityFilterShape,
    cursor: z.string().min(1).max(512).nullable(),
  })
  .refine(activityRangeIsOrdered, unorderedRange)
export type ActivityPageQuery = z.infer<typeof activityPageQuerySchema>

/** The same filters always make the same query, whatever set them. */
export function normalizeActivityFilters(
  filters: ActivityFilters
): ActivityFilters {
  const q = filters.q?.trim().toLowerCase()
  return Object.fromEntries(
    Object.entries({ ...filters, q })
      .filter(([, value]) => value !== undefined && value !== "" && value)
      .sort(([left], [right]) => (left < right ? -1 : 1))
  )
}

/** The Relays someone sees the activity of, and which didn't answer for a page. */
export function activityRelays(
  pages: ReadonlyArray<ActivityPage>
): ActivityPage["relays"] {
  const missing = new Set(
    pages.flatMap(({ relays }) =>
      relays.flatMap(({ id, unavailable }) => (unavailable ? [id] : []))
    )
  )
  const relays = pages[0]?.relays ?? []
  return relays.every(({ id, unavailable }) => unavailable === missing.has(id))
    ? relays
    : relays.map((relay) => ({
        ...relay,
        unavailable: missing.has(relay.id),
      }))
}

/** Two pages, one after the other, as one. */
export function joinActivityPages(
  newer: ActivityPage,
  older: ActivityPage
): ActivityPage {
  return {
    items: [...newer.items, ...older.items],
    names: newer.names,
    nextCursor: older.nextCursor,
    readAt: newer.readAt,
    relays: activityRelays([newer, older]),
  }
}
