import { expect, it, vi } from "vite-plus/test"

import { holdingRelayVolumeReferences } from "@/lib/volume-reference-hold.server"
import { volumeReferencesHeld } from "@/lib/volume-reference-gate"

// The Relays are the only boundary: one holds, the other is unreachable.
vi.mock("@/lib/relay-registry", () => ({
  listPersistedRelays: async () => [
    { enabled: true, id: "relay-a", name: "Alpha" },
    { enabled: true, id: "relay-b", name: "Beta" },
  ],
}))
vi.mock("@/lib/relay-connection", () => ({
  reconnectRelayConnections: () => undefined,
  relayRpc: async (relay: { id: string }) => {
    if (relay.id === "relay-b") throw new Error("Relay is offline")
    return { held: true }
  },
}))

// Such a Relay could delete volumes the new database's Apps name.
it("refuses to replace Hearth's database when a Relay can't be told", async () => {
  const replace = vi.fn(async () => undefined)

  await expect(holdingRelayVolumeReferences(replace)).rejects.toThrow()
  expect(replace).not.toHaveBeenCalled()
  expect(volumeReferencesHeld()).toBeNull()
})
