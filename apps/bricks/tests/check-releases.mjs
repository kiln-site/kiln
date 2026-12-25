// PR check for the official catalog. Fetch schemas only for changed recipes,
// once per release. Local catalog generation and tests stay offline.
import { execFileSync } from "node:child_process"
import { readFile } from "node:fs/promises"
import Ajv2020 from "ajv/dist/2020.js"
import addFormats from "ajv-formats"
import { Result } from "effect"
import { Yaml } from "effect/encoding"

const root = new URL("../", import.meta.url)
// A recipe that names no minimum is for the newest Kiln there is. One bad
// recipe stops Hearth reading the whole catalog, and a recipe is live as soon
// as it is merged, so what reads a new field is released before it is used.
// A release is tagged before it is published, and a tag whose release then
// failed is no Kiln anyone can update to.
async function newestPublished() {
  const tags = execFileSync(
    "git",
    [
      "-c",
      "versionsort.suffix=-",
      "ls-remote",
      "--tags",
      "--refs",
      "--sort=-version:refname",
      "https://github.com/kiln-site/kiln",
      "v*",
    ],
    { encoding: "utf8" }
  ).matchAll(/refs\/tags\/v(\S+)/gu)
  for (const [, version] of tags) {
    const { ok, status } = await fetch(
      `https://github.com/kiln-site/kiln/releases/download/${encodeURIComponent("v" + version)}/release-manifest.json`,
      { method: "HEAD", signal: AbortSignal.timeout(15000) }
    )
    if (ok) return version
    if (status !== 404)
      throw new Error(`Could not read Kiln ${version} (HTTP ${status}).`)
  }
  throw new Error("Could not find the newest Kiln release.")
}
let newestRelease
const changed = execFileSync(
  "git",
  [
    "diff",
    "--name-only",
    "--relative",
    "--diff-filter=AM",
    "--no-renames",
    "-z",
    "HEAD^1",
    "HEAD",
    "--",
    "current/",
    "versions/",
  ],
  { cwd: root, encoding: "utf8" }
).split("\0")

const validators = new Map()
for (const path of changed) {
  if (!path.endsWith(".yml")) continue
  const recipe = Result.getOrThrow(
    Yaml.parse(await readFile(new URL(path, root), "utf8"))
  )
  const version =
    recipe.metadata.minKilnVersion ??
    (newestRelease ??= await newestPublished())
  if (!validators.has(version)) {
    const tag = encodeURIComponent("v" + version)
    const response = await fetch(
      `https://raw.githubusercontent.com/kiln-site/kiln/refs/tags/${tag}/apps/bricks/schema/brick-v2.schema.json`,
      { signal: AbortSignal.timeout(15000) }
    )
    if (!response.ok)
      throw new Error(
        `${path} needs a published Kiln version. Could not read the ${tag} schema (HTTP ${response.status}).`
      )
    const ajv = new Ajv2020({ strict: true })
    addFormats(ajv)
    validators.set(version, ajv.compile(await response.json()))
  }
  const validate = validators.get(version)
  if (!validate(recipe))
    throw new Error(
      `${path} fails the Kiln ${version} schema. Check metadata.minKilnVersion. ${JSON.stringify(validate.errors)}`
    )
}
