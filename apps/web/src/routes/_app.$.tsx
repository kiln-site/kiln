import { isInstanceId } from "@workspace/contracts/instance-id"
import { createFileRoute, notFound, redirect } from "@tanstack/react-router"

import { recoverPromise } from "@/effect/promise"
import { offerFullView } from "@/lib/route-access"
import { findInstancePage } from "@/server/instances"

// A URL Hearth has no page for, unless it names an instance by its ID, as
// one built from an ID the CLI printed does: `/<id>`, or a guessed word
// before it, such as `/apps/<id>` or `/databases/<id>/logs`. Those open the
// instance's own pages, with whatever followed the ID and the same query and
// hash; anything else, or an ID the person may not see, is not found.
export const Route = createFileRoute("/_app/$")({
  beforeLoad: async ({ context, location, params }) => {
    const named = namedInstance(params._splat ?? "")
    const page = named
      ? await recoverPromise(
          () => findInstancePage({ data: { id: named.id } }),
          () => null
        )
      : null
    if (named && page) {
      const hash = location.hash ? `#${location.hash}` : ""
      throw redirect({
        href: `${page}${named.rest}${location.searchStr}${hash}`,
        replace: true,
      })
    }
    if (named) offerFullView(context.queryClient)
    throw notFound({ routeId: "/_app" })
  },
})

function namedInstance(path: string) {
  const segments = path.split("/").filter(Boolean)
  const at = isInstanceId(segments[0]) ? 0 : isInstanceId(segments[1]) ? 1 : -1
  if (at < 0) return null
  return {
    id: segments[at] as string,
    rest: segments
      .slice(at + 1)
      .map((segment) => `/${encodeURIComponent(segment)}`)
      .join(""),
  }
}
