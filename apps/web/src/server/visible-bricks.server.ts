import {
  brickRevision,
  brickSourceLineage,
  type Brick,
} from "@workspace/contracts"

import { listBrickCatalogsEffect } from "@/effect/brick-catalogs"
import { listCustomBricksEffect } from "@/effect/custom-bricks"
import { InvalidRequestError } from "@/effect/errors"
import { runAppEffect } from "@/effect/runtime"
import { hasPlatformPermission } from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { hydrateBrickCatalogIcons } from "@/lib/brick-catalog-source.server"
import { defaultBrickCatalog } from "@/server/brick-catalogs.server"

// The Bricks someone may install from: those of Kiln's own catalog, of the
// catalogs they added, and of the ones published to everyone. Whoever asks
// for one kind filters for it.

/** A Brick someone sees, and whether Kiln's own catalog holds it. */
export interface VisibleBrick {
  brick: Brick
  own: boolean
}

// Whose copy of a Brick someone is offered, when several catalogs hold
// it: the one that says what its newest revision is
// (`brick-revisions.server.ts`), so what is installed is what its
// instances are then offered.
const authority = { community: 1, personal: 2 } as const

/**
 * Every Brick in the catalogs someone sees, each once. One that several
 * catalogs hold, read at different times, is Kiln's own catalog's, then a
 * published catalog's, then one of their own, and the newest revision among
 * equals.
 */
export async function visibleBricks(
  userId: string
): Promise<Array<VisibleBrick>> {
  const [own, added] = await Promise.all([
    defaultBrickCatalog(),
    runAppEffect(
      "brickCatalogs.visible",
      listBrickCatalogsEffect(userId, false)
    ).then((records) =>
      Promise.all(
        records.flatMap((record) =>
          record.snapshot
            ? [
                hydrateBrickCatalogIcons(record.snapshot).then((catalog) => ({
                  bricks: catalog.bricks,
                  rank: authority[record.visibility],
                })),
              ]
            : []
        )
      )
    ),
  ])
  const seen = new Map<string, VisibleBrick & { rank: number }>()
  for (const brick of own?.bricks ?? []) {
    seen.set(brickSourceLineage(brick.source), { brick, own: true, rank: 0 })
  }
  for (const { bricks, rank } of added) {
    for (const brick of bricks) {
      const lineage = brickSourceLineage(brick.source)
      const held = seen.get(lineage)
      if (
        !held ||
        rank < held.rank ||
        (rank === held.rank && brickRevision(brick) > brickRevision(held.brick))
      ) {
        seen.set(lineage, { brick, own: false, rank })
      }
    }
  }
  return [...seen.values()].map(({ brick, own: kilns }) => ({
    brick,
    own: kilns,
  }))
}

/**
 * The Bricks someone saved from links of their own, in no catalog, while
 * they may still use them. Only they see them.
 */
export async function customBricksOf(
  user: AuthenticatedUser
): Promise<Array<Brick>> {
  return hasPlatformPermission(user, "platform.bricks.add-custom")
    ? runAppEffect("customBricks.list", listCustomBricksEffect(user.id))
    : []
}

/**
 * Every Brick someone may install from: those of the catalogs they see,
 * then the ones they saved from links of their own. A link to a Brick a
 * catalog already holds is that catalog's Brick.
 */
export async function installableBricks(
  user: AuthenticatedUser
): Promise<Array<VisibleBrick>> {
  const [listed, custom] = await Promise.all([
    visibleBricks(user.id),
    customBricksOf(user),
  ])
  const sources = new Set(listed.map(({ brick }) => brick.source))
  return [
    ...listed,
    ...custom
      .filter((brick) => !sources.has(brick.source))
      .map((brick) => ({ brick, own: false })),
  ]
}

/**
 * The Brick a reference names among the ones a kind is created from: by
 * its source, or by the Brick that source is a revision of, or else by its
 * ID, which must then be one source's. An instance keeps the source it was
 * made from, which names the commit its catalog was read at then, so the
 * same Brick read at a later commit is still the one it names. Each kind
 * keeps its own candidates; every kind names one this way. Null when none
 * is named.
 */
export function namedBrick<Candidate>(
  candidates: ReadonlyArray<Candidate>,
  reference: string,
  brickOf: (candidate: Candidate) => Brick
): Candidate | null {
  const bySource = candidates.find(
    (candidate) => brickOf(candidate).source === reference
  )
  if (bySource) return bySource
  const lineage = brickSourceLineage(reference)
  const byLineage = candidates.find(
    (candidate) => brickSourceLineage(brickOf(candidate).source) === lineage
  )
  if (byLineage) return byLineage
  const byId = candidates.filter(
    (candidate) => brickOf(candidate).metadata.id === reference
  )
  if (new Set(byId.map((candidate) => brickOf(candidate).source)).size > 1) {
    throw new InvalidRequestError({
      message: `More than one of your catalogs has a Brick ${reference}; name it by its URL`,
    })
  }
  return byId[0] ?? null
}
