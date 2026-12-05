import { Predicate, Result } from "effect"
import { Yaml } from "effect/encoding"

// YAML as Kiln reads Bricks, catalogs and Kiln files, which can come from
// anywhere: one document, the YAML 1.2 core schema, no duplicate keys, and
// no tags beyond the core schema's.

// Aliases come back as shared references, so a few hundred bytes can stand
// for billions of values to whatever walks the result, as a schema or
// JSON.stringify does. No file Kiln reads comes near this many.
const MAXIMUM_VALUES = 100_000

/** The document's value, or the parser's account of what is wrong with it. */
export function parseYaml(text: string): Result.Result<unknown, string> {
  return Yaml.parse(text).pipe(
    Result.mapError((error) => error.message),
    Result.filterOrFail(
      (value) => !expandsPast(value, MAXIMUM_VALUES),
      () =>
        `YAML aliases expand the document past ${MAXIMUM_VALUES.toLocaleString("en-US")} values`
    )
  )
}

// Counts values as a walk meets them, so an alias counts each time it is
// used, and stops as soon as there are too many.
function expandsPast(document: unknown, limit: number): boolean {
  const pending: Array<unknown> = [document]
  let count = 0
  while (pending.length > 0) {
    const value = pending.pop()
    count += 1
    if (count > limit) return true
    if (Array.isArray(value)) {
      for (const item of value) pending.push(item)
    } else if (Predicate.isObject(value)) {
      for (const item of Object.values(value)) pending.push(item)
    }
  }
  return false
}
