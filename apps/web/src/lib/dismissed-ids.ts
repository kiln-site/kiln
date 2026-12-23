import { attempt } from "@/lib/attempt"

// What someone closed, by ID, kept in this browser so it stays closed across
// reloads. Storage may be full or off: then it just comes back next load.

export function readDismissedIds(storageKey: string): Set<string> {
  const ids = attempt<unknown>(
    () => JSON.parse(window.localStorage.getItem(storageKey) ?? "[]"),
    () => []
  )
  return new Set(
    Array.isArray(ids) && ids.every((id) => typeof id === "string") ? ids : []
  )
}

/** Keeps the last 50, which is more than are ever shown at once. */
export function saveDismissedIds(storageKey: string, ids: ReadonlySet<string>) {
  attempt(
    () =>
      window.localStorage.setItem(
        storageKey,
        JSON.stringify([...ids].slice(-50))
      ),
    () => {}
  )
}
