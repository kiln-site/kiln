import { z } from "zod"

import type { RelayVolume } from "./index.js"

/** The longest name a Relay's volume may have, as Hearth and the CLI take it. */
export const RELAY_VOLUME_NAME_MAX_LENGTH = 64

/** A Kiln volume's ID; see `relayVolumeSchema` for what a volume is. */
export const relayVolumeIdSchema = z.string().regex(/^[a-f0-9]{40}$/u)

export const relayVolumeNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(RELAY_VOLUME_NAME_MAX_LENGTH)

// The part of a volume's Docker name its name gives: lowercase letters,
// digits, and dashes, as Docker allows.
export function relayVolumeSlug(name: string): string {
  return (
    name
      .normalize("NFKD")
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, "-")
      .replace(/^-+/u, "")
      .slice(0, 40)
      .replace(/-+$/u, "") || "volume"
  )
}

/**
 * The volumes an App's backup takes with it: every Kiln volume it uses,
 * whichever other Apps use that one too.
 */
export function appBackupVolumes<
  Volume extends Pick<RelayVolume, "id" | "kind" | "users">,
>(
  appId: string,
  volumes: ReadonlyArray<Volume>
): Array<Volume & { id: string }> {
  return volumes.flatMap((volume) =>
    volume.id !== null &&
    volume.kind === "kiln" &&
    volume.users.some((user) => user.appId === appId)
      ? [{ ...volume, id: volume.id }]
      : []
  )
}
