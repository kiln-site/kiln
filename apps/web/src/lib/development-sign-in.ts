import type { BetterAuthPlugin } from "better-auth"
import { APIError, createAuthEndpoint } from "better-auth/api"
import { setSessionCookie } from "better-auth/cookies"
import * as z from "zod"

import { isAccountVerified } from "@/lib/account-policy"
import { developmentBypassEnabled } from "@/lib/environment"

/**
 * Signs a browser in to any account without its password, for switching
 * between a development installation's accounts. Like the development bypass,
 * it's refused anywhere else, and no HTTP route reaches it: only Kiln's
 * server functions do.
 */
export function developmentSignIn() {
  return {
    id: "development-sign-in",
    endpoints: {
      signInForDevelopment: createAuthEndpoint(
        "/development/sign-in",
        {
          method: "POST",
          body: z.object({ userId: z.string().min(1) }),
          metadata: { SERVER_ONLY: true },
          requireHeaders: true,
        },
        async (context) => {
          if (!developmentBypassEnabled()) throw new APIError("NOT_FOUND")
          const { internalAdapter } = context.context
          const { userId } = context.body
          let user = await internalAdapter.findUserById(userId)
          if (!user) {
            throw new APIError("NOT_FOUND", {
              message: "That account no longer exists.",
            })
          }
          // An invited account can't sign in until it's set up, which also
          // verifies it, so signing in to one here does that much.
          if (
            !isAccountVerified(user) &&
            (await internalAdapter.findAccounts(userId)).length === 0
          ) {
            user = await internalAdapter.updateUser(userId, {
              manuallyVerifiedAt: new Date(),
            })
          }
          const session = await internalAdapter.createSession(userId)
          await setSessionCookie(context, { session, user })
          return context.json({ userId })
        }
      ),
    },
  } satisfies BetterAuthPlugin
}
