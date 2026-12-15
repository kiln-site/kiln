import { describe, expect, it } from "vite-plus/test"
import {
  httpsBrickSource,
  projectRelayInstanceOverview,
  relayInstanceSchema,
} from "./index"

const instance = relayInstanceSchema.parse({
  connectAddress: "server.test",
  containerId: null,
  desiredState: "running",
  directory: "a".repeat(40),
  game: "Minecraft",
  id: "a".repeat(12),
  implementation: "Paper",
  javaVersion: "21",
  name: "Server",
  observedState: "running",
  service: "server",
  status: "running",
  version: "1.21.11",
  variables: { password: "startup-secret", public_setting: "also-config" },
  brickSource:
    "https://user:password@example.com/recipe.yaml?token=secret#secret",
})

describe("public instance projection", () => {
  it("removes configuration and embedded source secrets without mutating cached instances", () => {
    const projected = projectRelayInstanceOverview(instance)
    expect(projected).not.toHaveProperty("variables")
    expect(projected.brickSource).toBe("https://example.com/recipe.yaml")
    expect(projected.resources).toBe(instance.resources)
    expect(projected.lifecycle).toBe(instance.lifecycle)
    expect(instance.variables?.password).toBe("startup-secret")
    expect(relayInstanceSchema.safeParse(projected).success).toBe(true)
  })
})

// A database's directory and `kiln info` show its stored source to anyone
// who can read it.
describe("shown Brick source", () => {
  it("keeps a signed recipe URL's token and a catalog's local path out", () => {
    expect(
      httpsBrickSource(
        "https://user:password@example.com/recipe.yml?token=secret#secret"
      )
    ).toBe("https://example.com/recipe.yml")
    expect(httpsBrickSource("file:///srv/kiln/bricks/mysql.yml")).toBeNull()
    expect(httpsBrickSource("/srv/kiln/bricks/mysql.yml")).toBeNull()
  })
})
