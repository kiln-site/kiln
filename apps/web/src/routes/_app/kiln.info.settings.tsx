import * as React from "react"
import { createFileRoute } from "@tanstack/react-router"
import { relayIdSchema } from "@workspace/contracts"
import { z } from "zod"

import { KilnSettingsPage } from "@/components/kiln/kiln-settings-page"
import { pageTitle } from "@/lib/page-title"
import { kilnSettingsQueryOptions } from "@/lib/query-options"
import type { KilnSettingsTarget } from "@/server/kiln-settings.server"

export const Route = createFileRoute("/_app/kiln/info/settings")({
  // Whose settings: Hearth's when left out, `relays` for every Relay's, or
  // one Relay's ID.
  validateSearch: z.object({
    target: z.union([z.literal("relays"), relayIdSchema]).optional(),
  }),
  loaderDeps: ({ search }) => ({ target: search.target }),
  // A Relay's settings wait on the Relay, so the page opens without them.
  loader: async ({ context, deps }) => {
    const options = kilnSettingsQueryOptions(targetFrom(deps.target))
    if (deps.target) void context.queryClient.prefetchQuery(options)
    else await context.queryClient.ensureQueryData(options)
  },
  head: () => ({ meta: [{ title: pageTitle("Kiln Settings") }] }),
  component: KilnSettingsRoute,
})

function targetFrom(target: string | undefined): KilnSettingsTarget {
  if (!target) return { scope: "hearth" }
  if (target === "relays") return { scope: "relays" }
  return { scope: "relay", relayId: target }
}

function KilnSettingsRoute() {
  const { target } = Route.useSearch()
  const navigate = Route.useNavigate()
  const selected = React.useMemo(() => targetFrom(target), [target])
  const select = React.useCallback(
    (next: KilnSettingsTarget) =>
      void navigate({
        replace: true,
        search: {
          target:
            next.scope === "hearth"
              ? undefined
              : next.scope === "relays"
                ? "relays"
                : next.relayId,
        },
      }),
    [navigate]
  )
  return <KilnSettingsPage target={selected} onTargetChange={select} />
}
