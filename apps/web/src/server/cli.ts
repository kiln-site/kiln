import { matchingPolicies } from "@/effect/security-policies"
import { effectiveRules } from "@/lib/security-policies"
import { createServerFn } from "@tanstack/react-start"
import { getRequestHeaders } from "@tanstack/react-start/server"
import {
  cliAccessDurationSchema,
  cliAccessModeSchema,
} from "@workspace/contracts"
import { Effect } from "effect"
import { z } from "zod"

import {
  inspectCliAuthorizationEffect,
  listCliCredentialsEffect,
} from "@/effect/cli-access"
import { runAppEffect } from "@/effect/runtime"
import { requireEligibleAccount } from "@/lib/account-policy"
import { findBrowserAccountUser } from "@/lib/browser-accounts.server"
import { cliDefaultAccessDays } from "@/lib/environment"
import { runOperationPromise } from "@/operations/operation"
import {
  approveCliAuthorizationOperation,
  denyCliAuthorizationOperation,
  revokeCliCredentialOperation,
} from "@/server/account-access.server"
import {
  requireAuthenticatedUser,
  requireEligibleResourceUser,
  requireVerifiedUser,
} from "@/server/auth"

const userCodeInputSchema = z.object({
  userCode: z.string().min(8).max(12),
})

export const getCliAuthorizationRequest = createServerFn({ method: "GET" })
  .validator(userCodeInputSchema)
  .handler(async ({ data }) => {
    await requireVerifiedUser()
    const inspection = await runAppEffect(
      "cli.device.inspect",
      inspectCliAuthorizationEffect(data.userCode).pipe(
        Effect.match({
          onFailure: (cause) => ({
            request: null,
            requestError: cause.message,
          }),
          onSuccess: (request) => ({ request, requestError: null }),
        })
      )
    )
    return {
      defaultAccessDays: cliDefaultAccessDays(),
      ...inspection,
    }
  })

export const getCliWriteLimit = createServerFn({ method: "GET" })
  .validator(z.object({ sessionId: z.string().min(1).max(128).optional() }))
  .handler(async ({ data }) => {
    const active = await requireAuthenticatedUser()
    const user = data.sessionId
      ? await findBrowserAccountUser(getRequestHeaders(), data.sessionId)
      : active
    return effectiveRules(
      await runAppEffect("cli.writeLimit", matchingPolicies(user.id))
    ).cliHours
  })

export const approveCliAuthorization = createServerFn({ method: "POST" })
  .validator(
    userCodeInputSchema.extend({
      duration: cliAccessDurationSchema.or(z.int().min(1).max(8760)),
      mode: cliAccessModeSchema,
      // Another account signed in on this browser to link the CLI as,
      // without making it the account every tab uses.
      sessionId: z.string().min(1).max(128).optional(),
    })
  )
  .handler(async ({ data: { sessionId, ...data } }) => {
    // Linking as another browser account needs only this browser signed in:
    // the account the CLI gets is the one that has to be eligible.
    let user
    if (sessionId) {
      await requireAuthenticatedUser()
      user = await findBrowserAccountUser(getRequestHeaders(), sessionId)
      requireEligibleAccount(user)
    } else {
      user = await requireEligibleResourceUser()
    }
    return runOperationPromise(approveCliAuthorizationOperation, data, {
      user,
    })
  })

export const denyCliAuthorization = createServerFn({ method: "POST" })
  .validator(userCodeInputSchema)
  .handler(async ({ data }) =>
    runOperationPromise(denyCliAuthorizationOperation, data, {
      user: await requireVerifiedUser(),
    })
  )

export const getCliCredentials = createServerFn({ method: "GET" }).handler(
  async () => {
    const user = await requireVerifiedUser()
    return {
      credentials: await runAppEffect(
        "cli.credentials.list",
        listCliCredentialsEffect(user)
      ),
      defaultAccessDays: cliDefaultAccessDays(),
    }
  }
)

export const revokeCliCredential = createServerFn({ method: "POST" })
  .validator(z.object({ credentialId: z.uuid() }))
  .handler(async ({ data }) =>
    runOperationPromise(revokeCliCredentialOperation, data, {
      user: await requireVerifiedUser(),
    })
  )
