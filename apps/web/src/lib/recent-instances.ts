import * as React from "react"
import { useRouterState } from "@tanstack/react-router"
import { Result } from "effect"

const storageKey = (userId: string) => "kiln:recent-instances:" + userId

// IDs are unique across kinds. Resolve them against the current user's
// directories on every visit, so a revoked grant drops out of the list.
function readRecent(userId: string) {
  return (
    Result.getOrElse(
      Result.try(() => window.localStorage.getItem(storageKey(userId))),
      () => null
    ) ?? ""
  )
}

export function RememberInstance({ userId }: { userId: string }) {
  const id = useRouterState({
    select: (state) => {
      const params = state.matches.at(-1)?.params as
        | {
            appId?: string
            serverId?: string
            databaseId?: string
            relayId?: string
          }
        | undefined
      return (
        params?.appId ??
        params?.databaseId ??
        params?.serverId ??
        params?.relayId
      )
    },
  })
  React.useEffect(() => {
    if (!id) return
    const previous = readRecent(userId).split(",").filter(Boolean)
    if (previous[0] === id) return
    const next = [id, ...previous.filter((item) => item !== id)].slice(0, 12)
    Result.try(() =>
      window.localStorage.setItem(storageKey(userId), next.join(","))
    )
  }, [id, userId])
  return null
}

export function useRecentInstances(userId: string) {
  const recent = React.useSyncExternalStore(
    subscribe,
    () => readRecent(userId),
    () => ""
  )
  return React.useMemo(() => recent.split(",").filter(Boolean), [recent])
}
function subscribe(listener: () => void) {
  window.addEventListener("storage", listener)
  return () => window.removeEventListener("storage", listener)
}
