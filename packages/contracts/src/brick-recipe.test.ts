import { describe, expect, it } from "vite-plus/test"
import { z } from "zod"

import {
  brickNamespace,
  brickRecipeSchema,
  redactedBrickInputs,
} from "./brick-recipe"

const metadata = {
  id: "example",
  name: "Example",
  summary: "An example.",
  author: "Kiln",
}

describe("showing a recipe", () => {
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
  it("takes no address that isn't Kiln's on GitHub for one of its own", () => {
    const own = "kiln-site"
    expect(
      brickNamespace(
        "https://raw.githubusercontent.com/kiln-site/kiln/main/paper.yml",
        own
      )
    ).toBe(own)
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
