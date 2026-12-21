import * as React from "react"
import { useRouterState } from "@tanstack/react-router"
import { Result } from "effect"
import { z } from "zod"
import { instanceIdSchema } from "@workspace/contracts/instance-id"
import { instancePageSegments } from "@workspace/contracts/instance-kind"

const storageKey = (userId: string) => "kiln:recent-pages:v1:" + userId
const visits = z
  .array(
    z.object({ path: z.string().max(96), at: z.number().int().nonnegative() })
  )
  .max(24)
export type Visit = z.infer<typeof visits>[number]

function read(userId: string) {
  return Result.getOrElse(
    Result.try(() => window.localStorage.getItem(storageKey(userId))),
    () => null
  )
}

function parse(value: string | null): Visit[] {
  if (!value) return []
  return Result.getOrElse(
    Result.try(() => visits.parse(JSON.parse(value))),
    () => []
  )
}

const roots = new Set<string>(Object.values(instancePageSegments))

export function visitedInstance(path: string) {
  const [, root, id, tab] = path.split("/")
  if (
    !root ||
    !roots.has(root) ||
    !id ||
    !instanceIdSchema.safeParse(id).success
  )
    return null
  return { root, id, tab }
}

// Remember pages, never arbitrary search parameters, file paths or credentials.
// Keep one entry per instance, reopening its last tab.
export function RememberPage({ userId }: { userId: string }) {
  const path = useRouterState({
    select: (state) => {
      const match = state.matches.at(-1)
      if (
        !match?.routeId.startsWith("/_app/") ||
        match.routeId === "/_app/dashboard" ||
        match.status !== "success"
      )
        return null
      const { pathname, search } = match
      const instance = visitedInstance(pathname)
      if (instance)
        return (
          "/" + instance.root + "/" + instance.id + "/" + (instance.tab ?? "")
        )
      const page = pathname.replace(/\/$/u, "")
      if (page === "/infra/instances" && "kind" in search) {
        if (search.kind === "app") return "/infra/apps"
        if (search.kind === "database") return "/infra/databases"
        if (search.kind === "server") return "/infra/servers"
      }
      // An exact static path, excluding dynamic routes such as a group ID.
      return match.routeId.includes("$") ? null : page
    },
  })
  React.useEffect(() => {
    if (!path) return
    const instance = visitedInstance(path)
    const previous = parse(read(userId)).filter((item) =>
      instance
        ? visitedInstance(item.path)?.id !== instance.id
        : item.path !== path
    )
    const next = [{ path, at: Date.now() }, ...previous].slice(0, 24)
    Result.try(() =>
      window.localStorage.setItem(storageKey(userId), JSON.stringify(next))
    )
  }, [path, userId])
  return null
}

function subscribe(listener: () => void) {
  window.addEventListener("storage", listener)
  return () => window.removeEventListener("storage", listener)
}

// Browser navigations can prefetch the same IDs as the mounted dashboard.
// The server only knows the account's favorites.
export function readRecentPages(userId: string) {
  return typeof window === "undefined" ? [] : parse(read(userId))
}

export function useRecentPages(userId: string) {
  const value = React.useSyncExternalStore(
    subscribe,
    () => read(userId),
    () => null
  )
  return React.useMemo(() => parse(value), [value])
}
