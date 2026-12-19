import { QueryClient, QueryObserver } from "@tanstack/react-query"
import { expect, test } from "vite-plus/test"

import { serverDirectoryQueryOptions } from "./query-options"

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
  const original = serverDirectoryQueryOptions([kept.id, removed.id])
  client.setQueryData(original.queryKey, [kept, removed])
  const cards = new QueryObserver(client, original)
  try {
    cards.setOptions(serverDirectoryQueryOptions([kept.id]))
    expect(cards.getCurrentResult().data).toEqual([kept])
    cards.setOptions(serverDirectoryQueryOptions(["c".repeat(12)]))
    expect(cards.getCurrentResult().data).toBeUndefined()
  } finally {
    cards.destroy()
    client.clear()
  }
})
