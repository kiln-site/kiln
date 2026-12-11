import {
  brickIdSchema,
  brickSourceLineage,
  databaseBrickProblem,
  databaseEngineSchema,
  httpsBrickSource,
  type Brick,
  type BrickRecipe,
  type DatabaseEngine,
} from "@workspace/contracts"

import { InvalidRequestError } from "@/effect/errors"
import { defaultBrickCatalog } from "@/server/brick-catalogs.server"
import { namedBrick } from "@/server/visible-bricks.server"

// The Bricks a database is created from: the database Bricks of Kiln's own
// catalog, each of a type Kiln has the login, dumps and viewer for, run the
// way that type needs. Another catalog's aren't offered or accepted yet:
// what Kiln does to a database relies on how these ones run it, which is
// more than a recipe can be checked for. The Relay checks what it can.

/** Every database Brick a database may be created from. */
export async function databaseBricks(): Promise<Array<Brick>> {
  return databaseBricksOf(await defaultBrickCatalog())
}

const databaseBricksOf = (catalog: { bricks: ReadonlyArray<Brick> } | null) =>
  (catalog?.bricks ?? []).filter(
    (brick) => databaseBrickProblem(brick) === null
  )

/**
 * The database Brick a reference names, as its Relay takes it, its source,
 * and the engine it runs, which is its type.
 */
export async function requiredDatabaseBrick(reference: string): Promise<{
  definition: BrickRecipe
  engine: DatabaseEngine
  source: string
}> {
  const catalog = await defaultBrickCatalog()
  if (!catalog) {
    throw new InvalidRequestError({
      message: "Kiln's Brick catalog can't be read right now; try again",
    })
  }
  const bricks = databaseBricksOf(catalog)
  // A database keeps the source it was made from, which names the commit
  // Kiln's catalog was read at then; the same Brick read at a later commit
  // is still its Brick. Only Kiln's own make databases, so no other
  // revision of one can be asked for.
  const lineage = brickSourceLineage(reference)
  const brick =
    namedBrick(bricks, reference, (it) => it) ??
    bricks.find((it) => brickSourceLineage(it.source) === lineage) ??
    null
  if (!brick) {
    // A stored source can carry a token or a path, so it is named only as
    // it may be shown.
    const named = brickIdSchema.safeParse(reference).success
      ? reference
      : httpsBrickSource(reference)
    throw new InvalidRequestError({
      message: `${named ?? "This"} isn't one of Kiln's database Bricks`,
    })
  }
  const { iconSvg: _iconSvg, source, ...definition } = brick
  return { definition, engine: databaseEngineSchema.parse(brick.type), source }
}
