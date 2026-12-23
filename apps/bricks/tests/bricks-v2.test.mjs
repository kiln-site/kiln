import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { test } from "node:test"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import Ajv2020 from "ajv/dist/2020.js"
import addFormats from "ajv-formats"
import { Result } from "effect"
import { Yaml } from "effect/encoding"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const loadJson = async (path) =>
  JSON.parse(await readFile(join(root, path), "utf8"))
const loadYaml = async (path) =>
  Result.getOrThrow(Yaml.parse(await readFile(join(root, path), "utf8")))

const ajv = new Ajv2020({ allErrors: true, strict: true })
addFormats(ajv)
const validateCatalog = ajv.compile(
  await loadJson("schema/catalog-v1.schema.json")
)
// Generated from the contract Kiln reads Bricks with
// (`packages/contracts/src/brick-recipe.ts`), which also checks what a JSON
// Schema can't say: templates, and which sections a kind and type have.
const validateBrick = ajv.compile(await loadJson("schema/brick-v2.schema.json"))

test("the official catalog and each Brick in it fit the format", async () => {
  const catalog = await loadYaml("current.yml")
  const index = await loadYaml("index.yml")
  assert.equal(
    validateCatalog(catalog),
    true,
    ajv.errorsText(validateCatalog.errors)
  )
  for (const { recipe: path } of index.recipes) {
    const brick = await loadYaml(path)
    assert.equal(
      validateBrick(brick),
      true,
      `${path}: ${ajv.errorsText(validateBrick.errors)}`
    )
    const marker = brick.deploy?.env?.KILN_INSTALLATION_MARKER
    if (marker) assert.match(marker, /^\.kiln-[a-zA-Z0-9._-]{1,58}$/u)
  }
})
