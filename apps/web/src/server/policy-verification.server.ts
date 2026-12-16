import { PermissionDeniedError } from "@/effect/errors"
import { getRequest } from "@tanstack/react-start/server"
import { matchingPolicies, type PolicyScope } from "@/effect/security-policies"
import { runAppEffect } from "@/effect/runtime"
import { requireAccountPassword } from "@/lib/auth-password"
import { requireTwoFactorCodeEffect } from "@/lib/auth-two-factor"
import type { AuthenticatedUser } from "@/lib/auth-session"
import {
  challengeHeader,
  effectiveRules,
  proofHeader,
  type Verification,
} from "@/lib/security-policies"
import { requireEligibleResourceUser } from "@/server/auth"

// Challenge only before dispatch. Nothing has been changed when the browser
// repeats the POST, and the second call checks permissions and policies afresh.
export async function verifyAction(
  user: AuthenticatedUser,
  check: Verification,
  cli = false
) {
  if (check === "none") return
  if (cli)
    throw new PermissionDeniedError({
      message:
        "This policy requires verification. Complete this action in Hearth.",
    })
  if (check === "password" && user.isDevelopmentBypass)
    return requireAccountPassword(user, "")
  if (check === "twoFactor" && !user.twoFactorEnabled)
    throw new Error("Enable two-factor authentication to perform this action.")
  const headers = getRequest().headers
  const proof = headers.get(proofHeader)
  if (!proof)
    throw new Response(null, {
      status: 428,
      headers: { [challengeHeader]: check },
    })
  if (proof.length > 1536) throw new Error("Invalid verification.")
  const value = decodeURIComponent(proof)
  if (!value || value.length > 128) throw new Error("Invalid verification.")
  if (check === "password") return requireAccountPassword(user, value)
  await runAppEffect(
    "policy.confirm",
    requireTwoFactorCodeEffect(user, value, headers)
  )
}

export async function accessActor(scopes: readonly PolicyScope[] = []) {
  const user = await requireEligibleResourceUser()
  const policies = await runAppEffect(
    "policy.access",
    matchingPolicies(user.id, scopes)
  )
  await verifyAction(user, effectiveRules(policies).access)
  return user
}
