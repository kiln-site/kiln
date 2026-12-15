import type { Brick } from "@workspace/contracts"
import { Result } from "effect"

// Only the recipe's source URL decides trust; catalog metadata such as the
// author is controlled by whoever publishes the catalog.
export function isVerifiedBrick(
  brick: Pick<Brick, "source">,
  gitRepositorySlug: string
): boolean {
  return verifiedBrickPath(brick.source, gitRepositorySlug) !== null
}

/**
 * Where a verified recipe is in Kiln's repository, as
 * `apps/bricks/current/paper.yml`, whichever commit its source names: the
 * same Brick at every revision. Null for any other source.
 */
export function verifiedBrickPath(
  source: string,
  gitRepositorySlug: string
): string | null {
  return Result.getOrElse(
    Result.try(() => {
      const url = new URL(source)
      const [owner, repository, reference, ...path] = url.pathname
        .split("/")
        .filter(Boolean)
      const file = path.join("/")
      return url.hostname.toLowerCase() === "raw.githubusercontent.com" &&
        `${owner}/${repository}`.toLowerCase() ===
          gitRepositorySlug.toLowerCase() &&
        (reference === "main" || /^[a-f0-9]{40}$/u.test(reference ?? "")) &&
        file.startsWith("apps/bricks/")
        ? file
        : null
    }),
    () => null
  )
}
