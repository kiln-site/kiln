import * as React from "react"
import { Result } from "effect"

const storageKey = "kiln:schedules:kiln-automations-hidden:v1"
const listeners = new Set<() => void>()
let hidden: boolean | undefined

// Whether this browser leaves Kiln's own automations out of the schedules.
// They start shown, as the server, which can't know, renders them.
function read(): boolean {
  hidden ??= Result.getOrElse(
    Result.try(() => window.localStorage.getItem(storageKey) === "true"),
    () => false
  )
  return hidden
}

// Another tab changed it: read it again.
function onStorage(event: StorageEvent) {
  if (event.key !== null && event.key !== storageKey) return
  hidden = undefined
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void) {
  if (listeners.size === 0) window.addEventListener("storage", onStorage)
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
    if (listeners.size > 0) return
    window.removeEventListener("storage", onStorage)
    // Unwatched, it may change elsewhere: read it again on return.
    hidden = undefined
  }
}

function setKilnAutomationsHidden(next: boolean) {
  hidden = next
  Result.try(() =>
    next
      ? window.localStorage.setItem(storageKey, "true")
      : window.localStorage.removeItem(storageKey)
  )
  for (const listener of listeners) listener()
}

const serverSnapshot = () => false

export function useKilnAutomationsHidden() {
  const current = React.useSyncExternalStore(subscribe, read, serverSnapshot)
  return [current, setKilnAutomationsHidden] as const
}
