import { describe, expect, it } from "vite-plus/test"
import { z } from "zod"

import {
  brickKeywords,
  brickSourceLineage,
  brickNamespace,
  brickReference,
  brickShownReference,
  brickRecipeSchema,
  redactedBrickInputs,
} from "./brick-recipe"

const metadata = {
  id: "example",
  name: "Example",
  summary: "An example.",
  author: "Kiln",
}

const gameServer = {
  format: "kiln.brick/v2",
  kind: "game-server",
  type: "minecraft",
  metadata,
  inputs: [
    { key: "version", label: "Version", type: "text", default: "26.2" },
    {
      key: "java",
      label: "Java",
      type: "select",
      options: ["17", "21", "25"],
      default: "21",
      suggest: [{ when: "version", from: "26.1", value: "25" }],
    },
  ],
  deploy: {
    type: "image",
    image: "ghcr.io/kiln-site/bricks-java:{{ java }}",
    env: { KILN_VERSION: "{{ version }}" },
    ports: [{ name: "game", port: 25565 }],
    volumes: ["/server"],
  },
  "game-server": { game: "Minecraft", stop: ["stop"] },
}

const database = {
  format: "kiln.brick/v2",
  kind: "database",
  type: "postgres",
  metadata,
  deploy: {
    type: "image",
    image: "postgres:17",
    env: { POSTGRES_PASSWORD: "{{ self.password }}" },
    ports: [{ name: "sql", port: 5432 }],
    volumes: ["/var/lib/postgresql/data"],
  },
  database: {
    connection:
      "postgresql://{{ self.username }}:{{ self.password }}@{{ self.host }}:{{ self.port }}/{{ self.database }}",
  },
}

const group = {
  format: "kiln.brick/v2",
  kind: "group",
  metadata,
  inputs: [{ key: "secret", label: "Secret", type: "secret", generate: true }],
  group: {
    members: {
      database: { brick: "postgres" },
      web: {
        kind: "app",
        deploy: {
          type: "image",
          image: "ghcr.io/umami-software/umami:postgresql-latest",
          env: { APP_SECRET: "{{ secret }}" },
          ports: [{ name: "web", port: 3000 }],
        },
        connect: { database: { DATABASE_URL: "{{ connection }}" } },
      },
    },
  },
}

function problems(recipe: unknown): Array<string> {
  const parsed = brickRecipeSchema.safeParse(recipe)
  return parsed.success
    ? []
    : parsed.error.issues.map(
        (issue) => `${issue.path.join(".")}: ${issue.message}`
      )
}

describe("kiln.brick/v2", () => {
  it("accepts a game server, a database and a group", () => {
    expect(problems(gameServer)).toEqual([])
    expect(problems(database)).toEqual([])
    expect(problems(group)).toEqual([])
  })
})

describe("showing a recipe", () => {
  it("keeps stored catalog terms out of instance membership", () => {
    const before = {
      ...gameServer,
      metadata: { ...gameServer.metadata, tags: ["steam"] },
    }
    const stored = brickRecipeSchema.parse(before)
    expect(stored).toEqual(before)
    expect(brickKeywords(stored)).toEqual(["steam"])
    expect(stored.tags).toBeUndefined()
    const current = brickRecipeSchema.parse({
      ...gameServer,
      metadata: { ...gameServer.metadata, keywords: ["java"] },
      tags: ["Nightly"],
    })
    expect(brickKeywords(current)).toEqual(["java"])
    expect(current.tags).toEqual(["Nightly"])
  })
  it("leaves out what a sensitive input holds, whatever its type", () => {
    const shown = redactedBrickInputs([
      {
        key: "token",
        label: "Token",
        type: "secret",
        default: "hunter2",
        suggest: [{ when: "name", matches: "^admin$", value: "hunter3" }],
      },
      {
        key: "tier",
        label: "Tier",
        type: "select",
        sensitive: true,
        options: ["gold", "silver"],
        default: "gold",
      },
      { key: "pin", label: "PIN", type: "number", sensitive: true, default: 1 },
      { key: "name", label: "Name", type: "text", default: "public" },
    ])
    expect(JSON.stringify(shown)).not.toMatch(/hunter|gold|silver/u)
    expect(shown.map((input) => input.default)).toEqual([
      "[redacted]",
      "[redacted]",
      "[redacted]",
      "public",
    ])
  })
})

describe("the schema editors read", () => {
  it("is the one generated from the contract", async () => {
    await expect(
      `${JSON.stringify(z.toJSONSchema(brickRecipeSchema), null, 2)}\n`
    ).toMatchFileSnapshot("../../../apps/bricks/schema/brick-v2.schema.json")
  })
})

describe("where a Brick comes from", () => {
  // Whose a Brick is decides whether it reads as one of Kiln's own, so it
  // comes from the address alone, which only that account can serve.
  it("names a Brick after the account or host its recipe is kept on", () => {
    const own = "kiln-site"
    const named = (source: string) =>
      brickReference({ metadata: { id: "paper" }, source }, own)
    const github = (owner: string, commit = "main") =>
      `https://raw.githubusercontent.com/${owner}/bricks/${commit}/paper.yml`
    expect(named(github("Billy"))).toBe("billy:paper")
    expect(named(github("billy", "a".repeat(40)))).toBe("billy:paper")
    expect(named("https://gitlab.com/billy/bricks/-/raw/main/paper.yml")).toBe(
      "gitlab.com/billy:paper"
    )
    expect(named("https://example.com/paper.yml")).toBe("example.com:paper")
    // Read from this installation's own files.
    expect(named("file:///workspace/apps/bricks/bricks/paper.yml")).toBe(
      "kiln-site:paper"
    )
    // No address that isn't that account's on GitHub is taken for it.
    for (const source of [
      "https://raw.githubusercontent.com.example.com/kiln-site/kiln/main/paper.yml",
      "https://raw.githubusercontent.com@example.com/kiln-site/kiln/main/paper.yml",
      "https://someone@raw.githubusercontent.com/kiln-site/kiln/main/paper.yml",
      "https://example.com/kiln-site/kiln/main/paper.yml",
      "https://kiln-site/paper.yml",
      "https://raw.githubusercontent.com/kiln-site/kiln/../../billy/bricks/main/paper.yml",
    ]) {
      expect(brickNamespace(source, own)).not.toBe(own)
    }
    // One of Kiln's own goes by its ID alone where it is shown.
    const shown = (source: string) =>
      brickShownReference({ metadata: { id: "paper" }, source }, own)
    expect(shown(github("kiln-site"))).toBe("paper")
    expect(shown(github("billy"))).toBe("billy:paper")
  })
})

it("never lets a Brick choose an App credential on behalf of the installer", () => {
  const input = {
    key: "bucket",
    label: "Bucket",
    type: "text",
    destination: "s3",
  }
  const recipe = {
    format: "kiln.brick/v2",
    kind: "app",
    metadata,
    deploy: { type: "image", image: "example", destination: "bucket" },
  }
  expect(
    brickRecipeSchema.safeParse({ ...recipe, inputs: [input] }).success
  ).toBe(true)
  for (const override of [
    { default: "123456abcdef" },
    { advanced: true },
    { destination: undefined },
  ]) {
    expect(
      brickRecipeSchema.safeParse({
        ...recipe,
        inputs: [{ ...input, ...override }],
      }).success
    ).toBe(false)
  }
})

it("keeps installed catalog Bricks on their update path across the keyword rename", () => {
  const repo = "https://raw.githubusercontent.com/kiln-site/kiln"
  const old = brickSourceLineage(repo + "/old/apps/bricks/bricks/mysql.yml")
  expect(brickSourceLineage(repo + "/new/apps/bricks/current/mysql.yml")).toBe(
    old
  )
  expect(
    brickSourceLineage(repo + "-fork/new/apps/bricks/current/mysql.yml")
  ).not.toBe(old)
  expect(
    brickSourceLineage(repo + "/new/apps/bricks/current/redis.yml")
  ).not.toBe(old)
})
