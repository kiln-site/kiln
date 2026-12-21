import { brickCatalogPath, type Brick } from "@workspace/contracts/brick-recipe"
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
 * The stable repository path for a verified recipe, across catalog moves
 * and revisions. Null for any other source.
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
        ? brickCatalogPath(file)
        : null
    }),
    () => null
  )
}
