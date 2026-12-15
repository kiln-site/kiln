import { Result } from "effect"
import type { RelayInstance } from "./index.js"

/** Overview and resource streams never carry startup secrets. Configuration has its own guarded endpoint. */
export function projectRelayInstanceOverview<T extends RelayInstance>(
  instance: T
): Omit<T, "variables" | "brickSource"> & Pick<RelayInstance, "brickSource"> {
  const { variables: _variables, brickSource, ...overview } = instance
  const source = publicBrickSource(brickSource)
  return source === undefined ? overview : { ...overview, brickSource: source }
}

/**
 * A Brick's source as it may be shown to someone who can't read the
 * instance's configuration, in an overview or an error: without the
 * credentials, query or fragment a URL can carry, and not at all when it
 * isn't a URL.
 */
export function publicBrickSource(
  source: string | undefined
): string | undefined {
  if (!source) return undefined
  const parsed = Result.try(() => new URL(source))
  // Invalid source strings can contain credentials too.
  if (Result.isFailure(parsed)) return undefined
  const url = parsed.success
  url.username = ""
  url.password = ""
  url.search = ""
  url.hash = ""
  return url.href
}

/**
 * A Brick's source as it is shown beside its ID, in `kiln info` or a
 * database's directory: an HTTPS URL without the credentials, query or
 * fragment it can carry, and never a path on a disk. Null otherwise: a
 * Brick read from there is named by its ID alone.
 */
export function httpsBrickSource(
  source: string | null | undefined
): string | null {
  const shown = publicBrickSource(source ?? undefined)
  return shown && URL.parse(shown)?.protocol === "https:" ? shown : null
}
