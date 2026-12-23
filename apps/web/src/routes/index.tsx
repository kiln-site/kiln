import { isAccountEnabled, isAccountVerified } from "@/lib/account-policy"
import { createFileRoute, redirect } from "@tanstack/react-router"
import { z } from "zod"

import { AuthPage } from "@/components/auth-page"
import { recoverPromise } from "@/effect/promise"
import { invitationReferenceFromRedirect } from "@/lib/invitation-auth"
import { pageTitle } from "@/lib/page-title"
import { getInvitationPreview } from "@/server/access"
import { getAuthState } from "@/server/auth"
import {
  rememberActiveBrowserAccountSession,
  resumeBrowserAccountSession,
} from "@/server/browser-accounts"

export const Route = createFileRoute("/")({
  validateSearch: z.object({
    addAccount: z.union([z.literal(true), z.literal("true")]).optional(),
    email: z.string().optional(),
    forgot: z.union([z.literal(true), z.literal("true")]).optional(),
    redirect: z.string().optional(),
    // The setup code from a Relay-installed Hearth's setup link.
    setup: z.string().max(256).optional(),
    signup: z.union([z.literal(true), z.literal("true")]).optional(),
    verified: z.union([z.literal(true), z.literal("true")]).optional(),
  }),
  beforeLoad: async ({ search }) => {
    const state = await getAuthState()
    // A sign-in abandoned at two-factor, or a revoked session, can leave
    // other accounts signed in on this browser with none active.
    if (!state.user && (await resumeBrowserAccountSession())) {
      throw redirect({
        href: search.redirect?.startsWith("/") ? search.redirect : "/",
      })
    }
    if (state.user && search.addAccount && !state.user.isDevelopmentBypass) {
      await rememberActiveBrowserAccountSession()
      return { ...state, addingAccount: true, invitationEmail: undefined }
    }
    if (!state.user) {
      const reference = invitationReferenceFromRedirect(search.redirect)
      const invitation = reference
        ? await recoverPromise(
            () => getInvitationPreview({ data: reference }),
            () => null
          )
        : null
      // A new person sets up their account on the invitation itself.
      if (invitation && !invitation.accountExists && search.redirect)
        throw redirect({ href: search.redirect })
      return {
        ...state,
        addingAccount: false,
        invitationEmail: invitation?.email,
      }
    }
    if (!isAccountEnabled(state.user) || !isAccountVerified(state.user)) {
      throw redirect({
        to: "/account-status",
        search: { redirect: search.redirect },
      })
    }
    if (search.redirect?.startsWith("/")) {
      throw redirect({ href: search.redirect })
    }
    throw redirect({ to: "/dashboard", replace: true })
  },
  loader: async ({ parentMatchPromise }) => ({
    homeUrl: (await parentMatchPromise).loaderData?.homeUrl,
  }),
  head: ({ loaderData, match }) => ({
    // Sign-up links and signed-out redirects add queries to this one page.
    // Search engines should list it once, without them.
    links: loaderData?.homeUrl
      ? [{ rel: "canonical", href: loaderData.homeUrl }]
      : [],
    meta: [
      {
        title: pageTitle(
          match.context.addingAccount ? "Add Account" : "Sign In"
        ),
      },
    ],
  }),
  // A setup link's code is in the page.
  headers: () => ({ "Cache-Control": "no-store" }),
  component: LoginRoute,
})

function LoginRoute() {
  const search = Route.useSearch()
  const {
    addingAccount,
    developmentBypassEnabled,
    emailDeliveryEnabled,
    invitationEmail,
    setupRequired,
    setupTokenRequired,
    signupEnabled,
  } = Route.useRouteContext()
  return (
    <AuthPage
      addingAccount={addingAccount}
      key={`${invitationEmail ?? ""}:${search.forgot ? "forgot" : ""}`}
      developmentBypassEnabled={developmentBypassEnabled && !addingAccount}
      emailDeliveryEnabled={emailDeliveryEnabled}
      initialEmail={invitationEmail ?? search.email}
      lockedEmail={invitationEmail}
      forgotPassword={Boolean(search.forgot)}
      redirectPath={search.redirect}
      setupRequired={setupRequired}
      setupToken={search.setup}
      setupTokenRequired={setupTokenRequired}
      signupEnabled={signupEnabled}
      verified={Boolean(search.verified)}
    />
  )
}
