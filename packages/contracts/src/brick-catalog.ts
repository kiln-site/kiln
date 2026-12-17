import { z } from "zod"
import {
  brickMetadataSchema,
  brickRevision,
  supportsBrickVersion,
  type BrickRecipe,
} from "./brick-recipe.js"

export const brickCatalogMetadataShape = {
  name: z.string().trim().min(1).max(80).optional(),
  author: z.string().trim().min(1).max(80).optional(),
  docs: z
    .url()
    .max(2_048)
    .regex(/^https?:\/\//iu, "Catalog docs must use HTTP or HTTPS")
    .optional(),
  support: z
    .url()
    .max(2_048)
    .regex(/^https?:\/\//iu, "Catalog support must use HTTP or HTTPS")
    .optional(),
}

const path = z.string().min(1).max(2048)
const entry = z.strictObject({
  id: brickMetadataSchema.shape.id,
  name: brickMetadataSchema.shape.name,
  revision: brickMetadataSchema.shape.revision.unwrap(),
  minKilnVersion: brickMetadataSchema.shape.minKilnVersion,
  recipe: path,
})
export type BrickCatalogEntry = z.infer<typeof entry>

export const brickCatalogDocumentSchema = z.discriminatedUnion("format", [
  z.strictObject({
    format: z.literal("kiln.catalog/v1"),
    ...brickCatalogMetadataShape,
    recipes: z.array(path).min(1).max(256),
  }),
  z
    .strictObject({
      format: z.literal("kiln.catalog/v2"),
      ...brickCatalogMetadataShape,
      recipes: z.array(entry).min(1).max(4096),
    })
    .superRefine(({ recipes }, context) => {
      const ids = new Set<string>()
      const revisions = new Set<string>()
      for (const item of recipes) {
        ids.add(item.id)
        const key = `${item.id}@${item.revision}`
        if (revisions.has(key)) {
          context.addIssue({
            code: "custom",
            message: `Duplicate Brick revision ${key}`,
          })
        }
        revisions.add(key)
      }
      if (ids.size > 256)
        context.addIssue({
          code: "custom",
          message: "Catalog exceeds 256 Bricks",
        })
    }),
])
export type BrickCatalogDocument = z.infer<typeof brickCatalogDocumentSchema>

type Reference = { recipe: string; entry?: BrickCatalogEntry }

/** Resolve before fetching. An older Kiln need never parse a future recipe. */
export function selectBrickRecipes(
  document: BrickCatalogDocument,
  version: string
): {
  selected: Array<Reference>
  unavailable: Array<BrickCatalogEntry>
} {
  if (document.format === "kiln.catalog/v1")
    return {
      selected: document.recipes.map((recipe) => ({ recipe })),
      unavailable: [],
    }

  const selected = new Map<string, BrickCatalogEntry>()
  const newer = new Map<string, BrickCatalogEntry>()
  for (const item of document.recipes) {
    const candidates = supportsBrickVersion(version, item.minKilnVersion)
      ? selected
      : newer
    if ((candidates.get(item.id)?.revision ?? 0) < item.revision)
      candidates.set(item.id, item)
  }
  return {
    selected: Array.from(selected.values(), (item) => ({
      recipe: item.recipe,
      entry: item,
    })),
    unavailable: Array.from(newer.values()).filter(
      (item) => !selected.has(item.id)
    ),
  }
}

/** An index can narrow discovery, but cannot override a recipe's identity or requirement. */
export function matchesBrickEntry(
  recipe: BrickRecipe,
  item: BrickCatalogEntry
): boolean {
  return (
    recipe.metadata.id === item.id &&
    brickRevision(recipe) === item.revision &&
    recipe.metadata.minKilnVersion === item.minKilnVersion
  )
}
