import { createFileRoute, redirect } from "@tanstack/react-router"
import { z } from "zod"
import { AccountClaimPage } from "@/components/account-claim-page"
import { getAccountClaimPreview } from "@/server/users"
import { accountReturnPath } from "@/lib/account-return-path"
import { pageTitle } from "@/lib/page-title"

export const Route = createFileRoute("/claim")({
  validateSearch: (search: Record<string, unknown>) => {
    const result = z
      .object({
        token: z.string().regex(/^[a-f0-9]{64}$/u),
        redirect: z.string().max(2048).optional(),
      })
      .safeParse(search)
    return result.success ? result.data : { token: "" }
  },
  loaderDeps: ({ search }) => ({
    redirectPath: search.redirect,
    token: search.token,
  }),
  loader: async ({ deps }) => {
    if (!deps.token) return null
    const claim = await getAccountClaimPreview({ data: { token: deps.token } })
    if (claim?.ready)
      throw redirect({
        to: "/",
        search: {
          email: claim.email,
          redirect: accountReturnPath(deps.redirectPath),
        },
      })
    return claim
  },
  head: () => ({
    meta: [
      { title: pageTitle("Claim Account") },
      { name: "referrer", content: "no-referrer" },
    ],
  }),
  headers: () => ({ "Cache-Control": "no-store" }),
  component: ClaimRoute,
})
function ClaimRoute() {
  const search = Route.useSearch()
  const claim = Route.useLoaderData()
  return (
    <AccountClaimPage
      key={search.token}
      token={search.token}
      email={claim?.email}
      redirectPath={search.redirect}
    />
  )
}
