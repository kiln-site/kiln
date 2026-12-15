import { readFileSync } from "node:fs"

import { brickSchema, parseYaml } from "@workspace/contracts"
import { Result } from "effect"
import { afterAll, describe, expect, it, vi } from "vite-plus/test"

import { disposeAppRuntime } from "@/effect/runtime"

vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`)
afterAll(() => disposeAppRuntime())

// Kiln's own catalog is read from its repository at the commit its branch
// is at, so each Brick's source names that commit.
const mysqlAt = (commit: string) =>
  `https://raw.githubusercontent.com/kiln-site/kiln/${commit}/apps/bricks/bricks/mysql.yml`
const created = mysqlAt("a".repeat(40))
const current = mysqlAt("b".repeat(40)).replace(
  "/bricks/bricks/",
  "/bricks/current/"
)

// Kiln's own catalog is fetched over the network. Here it was read again
// since the database was created, at a later commit.
vi.mock("@/server/brick-catalogs.server", () => ({
  defaultBrickCatalog: async () => ({
    bricks: [
      brickSchema.parse({
        ...(Result.getOrThrow(
          parseYaml(
            readFileSync(
              new URL("../../../bricks/current/mysql.yml", import.meta.url),
              "utf8"
            )
          )
        ) as Record<string, unknown>),
        source: current,
      }),
    ],
  }),
}))

import { requiredDatabaseBrick } from "./database-bricks.server"

// A database keeps the source it was created from, and is moved, copied
// and changed from it: Kiln's catalog having been read at another commit
// since mustn't make it no longer one of Kiln's Bricks.
describe("requiredDatabaseBrick", () => {
  it("finds a database's Brick after Kiln's catalog moved on a commit", async () => {
    const brick = await requiredDatabaseBrick(created)
    expect(brick.engine).toBe("mysql")
    expect(brick.source).toBe(current)
  })

  it("refuses another repository's copy of the same file", async () => {
    await expect(
      requiredDatabaseBrick(
        `https://raw.githubusercontent.com/someone/kiln/${"a".repeat(40)}/apps/bricks/bricks/mysql.yml`
      )
    ).rejects.toThrow()
  })

  it("names a source it can't find without its token", async () => {
    const refused = requiredDatabaseBrick(
      "https://bricks.example.com/mysql.yml?token=secret"
    )
    await expect(refused).rejects.toThrow("https://bricks.example.com/")
    await expect(refused).rejects.not.toThrow("secret")
  })
})
