import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import type { AddableKind } from "@/components/brick-kinds"
import { canCreateGameServers } from "@/lib/navigation-destinations"
import { infraRelayOptionsQueryOptions } from "@/lib/infra-directory"
import { accessCapabilitiesQueryOptions } from "@/lib/query-options"

const someRelayCreates = ({
  relays,
}: {
  relays: ReadonlyArray<{ canCreate: boolean }>
}) => relays.some((relay) => relay.canCreate)

// The kinds this person may add somewhere, in the order + prefers them.
export function useCreatableKinds(): ReadonlyArray<AddableKind> {
  const { data: gameServers = false } = useQuery({
    ...accessCapabilitiesQueryOptions(),
    select: canCreateGameServers,
  })
  const { data: apps = false } = useQuery({
    ...infraRelayOptionsQueryOptions("app"),
    select: someRelayCreates,
  })
  const { data: databases = false } = useQuery({
    ...infraRelayOptionsQueryOptions("database"),
    select: someRelayCreates,
  })
  return React.useMemo(
    () =>
      (
        [
          ["game-server", gameServers],
          ["app", apps],
          ["database", databases],
        ] as const
      ).flatMap(([kind, creatable]) => (creatable ? [kind] : [])),
    [apps, databases, gameServers]
  )
}
