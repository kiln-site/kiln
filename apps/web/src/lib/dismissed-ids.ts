import { Option, Result, Schema } from "effect"

// What someone closed, by ID, kept in this browser so it stays closed across
// reloads. Storage may be full or off: then it just comes back next load.

const DismissedIds = Schema.fromJsonString(Schema.Array(Schema.String))

export function readDismissedIds(storageKey: string): Set<string> {
  const stored = Result.try(() => window.localStorage.getItem(storageKey))
  const ids = Result.isSuccess(stored)
    ? Schema.decodeUnknownOption(DismissedIds)(stored.success ?? "[]")
    : Option.none()
  return new Set(Option.getOrElse(ids, () => []))
}

/** Keeps the last 50, which is more than are ever shown at once. */
export function saveDismissedIds(storageKey: string, ids: ReadonlySet<string>) {
  Result.try(() =>
    window.localStorage.setItem(storageKey, JSON.stringify([...ids].slice(-50)))
  )
}
