import {
  brickKeywords,
  brickGame,
  type Brick,
  type BrickKind,
} from "@workspace/contracts/brick-recipe"
import type { HostedKind } from "@workspace/contracts/instance-kind"

// What the Brick browser shows differently for each kind of instance: the
// categories its Bricks sort into, and what a row says its Brick is.
// Everything else about browsing Bricks is the same for every kind.

/** The kinds of instance someone picks a Brick for. */
export type PickableBrickKind = Extract<
  BrickKind,
  "app" | "database" | "game-server" | "tunnel"
>

export interface BrickKindPresentation {
  /** What the kind is called where someone chooses between kinds. */
  name: string
  /** The kind as the rest of Hearth knows it, for its icon and colour. */
  instanceKind: HostedKind
  /** Offered after "All", in this order. */
  categories: ReadonlyArray<{ id: string; label: string }>
  /** Which of them a Brick is in. */
  category: (brick: Brick) => string
  /** What a row says its Brick is, after where it came from. */
  label: (brick: Brick) => string
}

function gameServerCategory(brick: Brick): string {
  const keywords = new Set(
    brickKeywords(brick).map((keyword) => keyword.toLowerCase())
  )
  const image = brick.deploy?.type === "image" ? brick.deploy.image : ""
  if (keywords.has("steam") || image.toLowerCase().includes("steam")) {
    return "steam"
  }
  if (brick.type === "minecraft") return "minecraft"
  return "other"
}

function gameLabel(brick: Brick): string {
  const keywords = new Set(brickKeywords(brick))
  const game = brickGame(brick)
  if (keywords.has("java")) return `${game} - Java`
  if (keywords.has("bedrock")) return `${game} - Bedrock`
  return game
}

// Kiln has a viewer and dumps for the SQL engines; the others keep keys.
const keyValueTypes: ReadonlySet<string> = new Set(["redis", "valkey"])

/** Every kind the Add dialog adds, each from a Brick. */
export type AddableKind = PickableBrickKind

/** What each kind is called where someone chooses between kinds. */
export const addableKindNames: Record<
  AddableKind,
  { instanceKind: HostedKind; name: string }
> = {
  app: { instanceKind: "app", name: "App" },
  database: { instanceKind: "database", name: "Database" },
  "game-server": { instanceKind: "server", name: "Game Server" },
  tunnel: { instanceKind: "tunnel", name: "Tunnel" },
}

/** Every kind someone can pick a Brick for, in the order they're offered. */
export const pickableBrickKinds: ReadonlyArray<PickableBrickKind> = [
  "game-server",
  "database",
  "app",
  "tunnel",
]

// What an App Brick deploys, which is all that tells Kiln's own apart.
const appDeployLabels = {
  compose: "Compose project",
  dockerfile: "Built from a Dockerfile",
  image: "Image",
} as const

export const brickKindPresentations: Record<
  PickableBrickKind,
  BrickKindPresentation
> = {
  app: {
    name: "App",
    instanceKind: "app",
    categories: [],
    category: () => "",
    label: (brick) =>
      brick.deploy
        ? appDeployLabels[brick.deploy.type]
        : // A group, offered here for the App it makes.
          "App with a database",
  },
  database: {
    name: "Database",
    instanceKind: "database",
    categories: [
      { id: "sql", label: "SQL" },
      { id: "key-value", label: "Key-value" },
    ],
    category: (brick) =>
      keyValueTypes.has(brick.type ?? "") ? "key-value" : "sql",
    label: (brick) =>
      keyValueTypes.has(brick.type ?? "") ? "Key-value store" : "SQL database",
  },
  // A tunnel Brick's type is what it joins through, Tailscale for now.
  tunnel: {
    name: "Tunnel",
    instanceKind: "tunnel",
    categories: [],
    category: () => "",
    label: (brick) => (brick.type === "tailscale" ? "Tailscale" : "Tunnel"),
  },
  "game-server": {
    name: "Game Server",
    instanceKind: "server",
    categories: [
      { id: "minecraft", label: "Minecraft" },
      { id: "steam", label: "Steam" },
      { id: "other", label: "Other" },
    ],
    category: gameServerCategory,
    label: gameLabel,
  },
}
