import {
  reserveInstanceIdEffect,
  type DirectoryKind,
} from "@/effect/instance-ids"
import { runAppEffect } from "@/effect/runtime"

/** Reserves a new instance ID, for promise code. */
export function reserveInstanceId(
  kind: DirectoryKind,
  requestKey: string | null = null,
  relayId: string | null = null,
  creatorCredentialId: string | null = null
): Promise<string> {
  return runAppEffect(
    "instanceIds.reserve",
    reserveInstanceIdEffect(kind, requestKey, relayId, creatorCredentialId)
  )
}
