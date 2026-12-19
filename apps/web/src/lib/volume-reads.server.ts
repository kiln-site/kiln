import {
  relayVolumeNamesSchema,
  relayVolumeTableSchema,
  relayVolumesSchema,
  type RelayVolumeRead,
} from "@workspace/contracts"

import type { PersistedRelay } from "@/lib/relay-registry"

// Callers authorize the read. Keep the operation, view and response parser
// together so a new caller doesn't have to know the Relay wire format.
async function read(
  relay: PersistedRelay,
  request: RelayVolumeRead,
  subject?: string,
  timeoutMs = 30_000,
  signal?: AbortSignal
) {
  const { relayRpc } = await import("@/lib/relay-connection")
  return relayRpc(
    relay,
    "relay.volumes.read",
    request,
    timeoutMs,
    subject,
    signal
  )
}

/** Full usage across all Apps. Required for ownership and deletion decisions. */
export async function readRelayVolumes(
  relay: PersistedRelay,
  subject?: string,
  timeoutMs?: number
) {
  return relayVolumesSchema.parse(
    await read(relay, { view: "inventory" }, subject, timeoutMs)
  )
}

export async function readVolumeNames(
  relay: PersistedRelay,
  id: string | null
) {
  return relayVolumeNamesSchema.parse(await read(relay, { view: "names", id }))
}

export async function readVolumeTable(relay: PersistedRelay, subject?: string) {
  return relayVolumeTableSchema.parse(
    await read(relay, { view: "table" }, subject)
  )
}

/** Other users and mounts are absent. Never infer exclusive ownership from this. */
export async function readAppVolumes(
  relay: PersistedRelay,
  request: Extract<RelayVolumeRead, { appId: string }>,
  options: { subject?: string; timeoutMs?: number; signal?: AbortSignal } = {}
) {
  return relayVolumesSchema.parse(
    await read(
      relay,
      request,
      options.subject,
      options.timeoutMs,
      options.signal
    )
  )
}
