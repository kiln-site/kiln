import { createFileRoute, redirect, useLocation } from "@tanstack/react-router"
import { z } from "zod"

import { CliAuthorizationPage } from "@/components/cli-authorization-page"
import { pageTitle } from "@/lib/page-title"
import { getAuthState } from "@/server/auth"
import { getBrowserAccounts } from "@/server/browser-accounts"
import { getCliAuthorizationRequest } from "@/server/cli"

export const Route = createFileRoute("/cli/authorize")({
  validateSearch: z.object({
    // The account the CLI expects, which the page chooses first.
    // A hint too long to be an email is dropped, not refused.
    account: z
      .string()
      .optional()
      .transform((value) =>
        value?.trim() && value.length <= 254 ? value.trim() : undefined
      ),
    code: z.string().max(12).optional(),
  }),
  beforeLoad: async ({ location, search }) => {
    const state = await getAuthState()
    if (!state.user) {
      throw redirect({
        to: "/",
        search: {
          redirect: location.href,
          ...(search.account ? { email: search.account } : {}),
        },
      })
    }
    return { user: state.user }
  },
  loaderDeps: ({ search }) => ({ code: search.code }),
  loader: async ({ context, deps }) => {
    const [request, accounts] = await Promise.all([
      deps.code
        ? getCliAuthorizationRequest({ data: { userCode: deps.code } })
        : { defaultAccessDays: 30, request: null, requestError: null },
      // The development bypass stands in for every session, so there is no
      // other account to choose.
      context.user.isDevelopmentBypass ? [] : getBrowserAccounts(),
    ])
    return { ...request, accounts }
  },
  head: () => ({ meta: [{ title: pageTitle("Authorize CLI") }] }),
  component: CliAuthorizationRoute,
})

function CliAuthorizationRoute() {
  const data = Route.useLoaderData()
  const { account } = Route.useSearch()
  const { user } = Route.useRouteContext()
  const navigate = Route.useNavigate()
  const returnTo = useLocation({ select: (location) => location.href })
  return (
    <CliAuthorizationPage
      {...data}
      accountHint={account ?? null}
      returnTo={returnTo}
      user={user}
      onCodeSubmit={(code) => {
        void navigate({
          search: (previous) => ({
            ...previous,
            code: code.trim().toUpperCase(),
          }),
        })
      }}
    />
  )
}
