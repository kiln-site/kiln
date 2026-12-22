import { Result } from "effect"
import { z } from "zod"

import { betterAuthSecrets } from "@/lib/environment"
import { decryptWithKeyring, encryptWithKeyring } from "../../keyring.mjs"

const cursorPurpose = "kiln-activity-cursor"

const activityCursorSchema = z.strictObject({
  at: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  id: z.string().min(1).max(120),
  source: z.string().min(1).max(160),
})

/**
 * A place in Activity. Its histories are merged newest first, and events of
 * the same moment by the history they're in, so this names one place in all
 * of them: each goes on from what follows it there. It's sealed, since that
 * can be an event the person reading may not see, or a server's they can't.
 */
export type ActivityCursor = z.infer<typeof activityCursorSchema>

export function encodeActivityCursor({
  at,
  id,
  source,
}: ActivityCursor): string {
  return encryptWithKeyring(
    JSON.stringify({ at, id, source }),
    betterAuthSecrets(),
    cursorPurpose
  )
}

export function decodeActivityCursor(
  encoded: string | null
): ActivityCursor | null {
  if (encoded === null) return null
  const decoded = Result.try(() =>
    JSON.parse(
      decryptWithKeyring(encoded, betterAuthSecrets(), cursorPurpose).plaintext
    )
  )
  const parsed = Result.isSuccess(decoded)
    ? activityCursorSchema.safeParse(decoded.success)
    : null
  if (!parsed?.success) throw new Error("Invalid activity cursor")
  return parsed.data
}
