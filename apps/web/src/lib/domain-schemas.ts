import { Result } from "effect"
import { z } from "zod"

export const domainNameSchema = z
  .string()
  .trim()
  .transform((value) => value.replace(/^[.]+|[.]+$/gu, "").toLowerCase())
  .pipe(
    z
      .string()
      .min(3, "Enter a domain")
      .max(253)
      .regex(
        /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u,
        "Enter a fully qualified domain"
      )
  )

export const vanityLabelSchema = z
  .string()
  .trim()
  .transform((value) => value.toLowerCase())
  .pipe(
    z
      .string()
      .min(1, "Enter a server address")
      .max(63)
      .regex(
        /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u,
        "Use lowercase letters, numbers, and single hyphens"
      )
  )

/** Whether `domain` is `zoneName` or a name inside it. */
export function domainInZone(domain: string, zoneName: string): boolean {
  return domain === zoneName || domain.endsWith(`.${zoneName}`)
}

/** Older zone caches and some Cloudflare responses lack account details. */
export interface CloudflareZone {
  id: string
  name: string
  account?: { id: string; name?: string }
}

// A vanity domain also remembers its zone if the cached list changed.
export function connectionZones(connection: {
  previousZones: ReadonlyArray<{ id: string; name: string }>
  zones: ReadonlyArray<{ id: string; name: string }>
  domains: ReadonlyArray<{ zoneId: string; zoneName: string }>
}) {
  return [
    ...connection.zones,
    ...connection.previousZones,
    ...connection.domains.map(({ zoneId, zoneName }) => ({
      id: zoneId,
      name: zoneName,
    })),
  ]
}

// Moving a zone between Cloudflare accounts changes its ID. Only follow
// a missing ID to one active zone with exactly the saved zone's name.
// In particular, a parent zone can't stand in for a delegated subdomain.
export function zoneReplacements(
  previous: ReadonlyArray<{ id: string; name: string }>,
  zones: ReadonlyArray<{ id: string; name: string }>
): Map<string, string> {
  const reachable = new Set(zones.map(({ id }) => id))
  const byName = new Map<string, string | null>()
  for (const { id, name } of zones) {
    const key = name.toLowerCase()
    byName.set(key, byName.has(key) ? null : id)
  }
  const replacements = new Map<string, string>()
  for (const { id, name } of previous) {
    const replacement = byName.get(name.toLowerCase())
    if (replacement && !reachable.has(id)) replacements.set(id, replacement)
  }
  return replacements
}

export const domainBlacklistPatternsSchema = z
  .array(z.string().trim().min(1).max(128))
  .max(32)

/**
 * A reserved-names line that stands for profanity, spelled out or disguised,
 * from the list Kiln ships rather than a regular expression.
 */
export const badWordsPattern = "{{bad-words}}"

export const defaultDomainBlacklistPatterns = [
  badWordsPattern,
  "^(admin|api|ftp|mail|profiles|status|support|www)$",
] as const

export function validateBlacklistPatterns(
  patterns: ReadonlyArray<string>
): Array<string> {
  return patterns.map((pattern, index) =>
    pattern === badWordsPattern
      ? pattern
      : Result.getOrThrow(
          Result.try({
            try: () => {
              new RegExp(pattern, "iu")
              return pattern
            },
            catch: () =>
              new Error(`Blacklist pattern ${index + 1} is not valid`),
          })
        )
  )
}
