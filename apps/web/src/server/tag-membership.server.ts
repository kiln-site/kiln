import { InvalidRequestError } from "@/effect/errors"
import { databaseTable } from "@/lib/database-config"

export const invalidTag = (message: string) =>
  new InvalidRequestError({ message })
export const tagKey = (id: string) => "tag:" + id
export const marks = (values: readonly unknown[]) =>
  values.map(() => "?").join(",")

// Expand the union once. Callers intersect these IDs with their supported,
// authorized targets. A Relay never implicitly selects its hosted instances.
export const taggedIdsSql = (ids: readonly string[]) =>
  `SELECT DISTINCT subject_id FROM ${databaseTable("tag_member")} WHERE tag_id IN (${marks(ids)})`
