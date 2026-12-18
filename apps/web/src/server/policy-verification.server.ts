import { Result } from "effect"
import { PermissionDeniedError, AuthenticationError } from "@/effect/errors"
import { getRequest } from "@tanstack/react-start/server"
import { matchingPolicies, verifyPolicyProof } from "@/effect/security-policies"
import { runAppEffect } from "@/effect/runtime"
import type { AuthenticatedUser } from "@/lib/auth-session"
import {
  challengeHeader,
  effectiveRules,
  proofHeader,
  type Verification,
  type PolicyScope,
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
  const headers = getRequest().headers
  const proof = headers.get(proofHeader)
  // Let the shared verifier handle development identities and enrollment.
  if (
    !proof &&
    !user.isDevelopmentBypass &&
    (check !== "twoFactor" || user.twoFactorEnabled)
  )
    throw new Response(null, {
      status: 428,
      headers: { [challengeHeader]: check },
    })
  let value = ""
  if (proof) {
    const invalid = () =>
      new AuthenticationError({ message: "Invalid verification." })
    if (proof.length > 1536) throw invalid()
    value = Result.try(() => decodeURIComponent(proof)).pipe(
      Result.getOrElse(() => "")
    )
    if (!value || value.length > 128) throw invalid()
  }
  await runAppEffect(
    "policy.confirm",
    verifyPolicyProof(user, check, value, headers)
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
