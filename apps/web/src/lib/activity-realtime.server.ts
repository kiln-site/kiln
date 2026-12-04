import { publishRealtimeChange } from "@/lib/realtime-source.server"

/**
 * Tells whoever can see a Relay that its Activity has something new: an
 * audited request its Relay ran, or Hearth's own record of a change on it.
 */
export function publishActivity(relayId: string): void {
  publishRealtimeChange({
    audience: { kind: "relays", relayIds: [relayId] },
    scope: { relayId },
    topics: ["activity"],
    type: "hearth.invalidate",
  })
}
