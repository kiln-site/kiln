import { type IndexedEntry, indexEntries } from "~/lib/search"

// The search index is its own chunk, fetched the first time search opens or
// its button is hovered, so pages don't pay for it.
let indexPromise: Promise<Array<IndexedEntry>> | null = null
export function preloadSearchIndex(): Promise<Array<IndexedEntry>> {
  indexPromise ??= import("virtual:docs/search").then((module) =>
    indexEntries(module.default)
  )
  return indexPromise
}
