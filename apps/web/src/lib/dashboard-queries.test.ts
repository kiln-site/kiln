import { QueryClient, QueryObserver } from "@tanstack/react-query"
import { expect, test } from "vite-plus/test"

import {
  dashboardServerQueryOptions,
  dashboardSources,
} from "./dashboard-queries"

const access = {
  isPlatformAdmin: true,
  canAdministerKiln: true,
  isRelayCreator: false,
  canManageAccess: true,
  canManageRelays: true,
  grants: [],
}

test("changing the game server selection keeps only matching cards while the next list loads", () => {
  const client = new QueryClient()
  const kept = {
    id: "a".repeat(12),
    name: "Survival",
    brickId: "minecraft-paper",
    game: "Minecraft",
    implementation: "Paper",
    version: "1.21",
    connectAddress: "play.example.test:25565",
    owner: null,
    relayId: "1".repeat(12),
    relayName: "Home",
  }
  const removed = { ...kept, id: "b".repeat(12), name: "Creative" }
  const favorites = [kept, removed].map(({ id, relayId }) => ({
    kind: "server" as const,
    id,
    relayId,
  }))
  const visit = { path: "/server/" + removed.id + "/console", at: 1 }
  const original = dashboardServerQueryOptions(
    dashboardSources(access, favorites, [visit]).serverIds
  )
  client.setQueryData(original.queryKey, [kept, removed])
  const cards = new QueryObserver(client, original)
  try {
    // Unstarring a recent game server still leaves its entry in the rail.
    const remaining = favorites.slice(0, 1)
    cards.setOptions(
      dashboardServerQueryOptions(
        dashboardSources(access, remaining, [visit]).serverIds
      )
    )
    expect(cards.getCurrentResult().data).toEqual([kept, removed])
    // When it also leaves Recents, only the still-starred card remains.
    cards.setOptions(
      dashboardServerQueryOptions(
        dashboardSources(access, remaining, []).serverIds
      )
    )
    expect(cards.getCurrentResult().data).toEqual([kept])
    cards.setOptions(dashboardServerQueryOptions(["c".repeat(12)]))
    expect(cards.getCurrentResult().data).toBeUndefined()
  } finally {
    cards.destroy()
    client.clear()
  }
})
