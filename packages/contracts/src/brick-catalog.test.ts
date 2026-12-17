import { expect, it } from "vite-plus/test"
import {
  brickCatalogDocumentSchema,
  selectBrickRecipes,
} from "./brick-catalog.js"
import { brickSourceLineage } from "./brick-recipe.js"

const first = "0.1.0-nightly.20261216.034036"
const second = "0.1.0-nightly.20261216.035001"
const entry = (revision: number, minKilnVersion?: string) => ({
  id: "paper",
  name: "Paper",
  revision,
  minKilnVersion,
  recipe: `versions/${revision}/paper.yml`,
})
const catalog = (recipes: Array<ReturnType<typeof entry>>) =>
  brickCatalogDocumentSchema.parse({ format: "kiln.catalog/v2", recipes })

it("selects the highest usable revision across timestamped builds and stable promotion", () => {
  const index = catalog([
    entry(3, second),
    entry(1),
    entry(4, "0.1.0"),
    entry(2, first),
  ])
  const selected = (version: string) =>
    selectBrickRecipes(index, version).selected.map(
      (item) => item.entry?.revision
    )
  expect(selected("0.1.0-nightly.20261216.034035")).toEqual([1])
  expect(selected(first)).toEqual([2])
  expect(selected("0.1.0-nightly.20261216.035000")).toEqual([2])
  expect(selected(second)).toEqual([3])
  expect(selected("0.1.0-nightly.20261217.000001")).toEqual([3])
  expect(selected("0.1.0")).toEqual([4])
  expect(selected("0.1.1-nightly.20261217.000001")).toEqual([4])
  expect(selected("unknown")).toEqual([1])
})

it("refuses ambiguous revisions and impossible nightly timestamps", () => {
  expect(() => catalog([entry(1), entry(1, first)])).toThrow()
  expect(() => catalog([entry(1, "0.1.0-nightly.20261216")])).toThrow()
  expect(() => catalog([entry(2, "0.1.0-nightly.20260230.034036")])).toThrow()
})

it("keeps installations following the same recipe across versioned folders", () => {
  const root = "https://raw.githubusercontent.com/kiln-site/kiln"
  const source = brickSourceLineage(root + "/old/apps/bricks/current/paper.yml")
  expect(
    brickSourceLineage(root + "/new/apps/bricks/versions/3/paper.yml")
  ).toBe(source)
  expect(
    brickSourceLineage(root + "/new/apps/bricks/versions/3/other.yml")
  ).not.toBe(source)
})
