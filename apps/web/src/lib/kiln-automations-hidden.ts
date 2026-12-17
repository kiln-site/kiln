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

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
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
