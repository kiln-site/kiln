import {
  brickInputs,
  redactedBrickInputs,
  resourceKinds,
  type Brick,
  type BrickInput,
  type ResourceKind,
} from "@workspace/contracts"

import type { AuthenticatedUser } from "@/lib/auth-session"
import { installableAppBricks } from "@/server/app-bricks.server"
import { databaseBricks } from "@/server/database-bricks.server"
import { visibleGameServerBricks } from "@/server/game-server-changes.server"
import { namedBrick } from "@/server/visible-bricks.server"

// The Bricks someone creates a game server, an App or a database from, by
// kind, each from that kind's own candidates. A group Brick makes several
// instances, so it is no one kind's.

/** A Brick someone may create an instance of its kind from. */
export interface InstallableBrick {
  brick: Brick
  /**
   * What creating from it asks, as its page asks it: no secret Kiln
   * makes, and nothing of a sensitive input's values.
   */
  inputs: Array<BrickInput>
  kind: ResourceKind
}

async function candidates(
  user: AuthenticatedUser,
  kind: ResourceKind
): Promise<Array<Brick>> {
  switch (kind) {
    case "server":
      return visibleGameServerBricks(user)
    case "app":
      return (await installableAppBricks(user)).map(({ brick }) => brick)
    case "database":
      return databaseBricks()
  }
}

/** The Bricks someone may create from: of one kind, or of every kind. */
export async function installableBricksFor(
  user: AuthenticatedUser,
  kind?: ResourceKind
): Promise<Array<InstallableBrick>> {
  const kinds = kind ? [kind] : resourceKinds
  const listed = await Promise.all(
    kinds.map(async (each) =>
      (await candidates(user, each)).map((brick) => ({
        brick,
        inputs: redactedBrickInputs(
          brickInputs(brick).filter(
            (input) => !(input.type === "secret" && input.generate)
          )
        ),
        kind: each,
      }))
    )
  )
  return listed.flat()
}

/**
 * The source of the Brick of a kind a reference names, of those someone
 * may create from; null when none of theirs is.
 */
export async function installableBrickSource(
  user: AuthenticatedUser,
  kind: ResourceKind,
  reference: string
): Promise<string | null> {
  return (
    namedBrick(await candidates(user, kind), reference, (brick) => brick)
      ?.source ?? null
  )
}
