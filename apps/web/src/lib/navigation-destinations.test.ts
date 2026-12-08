import { createMemoryHistory, createRouter } from "@tanstack/react-router"
import { describe, expect, it, vi } from "vite-plus/test"

import { appDestinationLink } from "@/lib/navigation-destinations"
import { createAppClients } from "@/lib/query-client"
import { routeTree } from "@/routeTree.gen"

// The route tree imports Hearth's server modules, which read this on import.
vi.hoisted(() => {
  process.env.BETTER_AUTH_SECRETS ??= `1:${"x".repeat(32)}`
})

const appId = "9fc3d29b0331"

function hrefFrom(
  pathname: string,
  link: ReturnType<typeof appDestinationLink>
) {
  const router = createRouter({
    context: createAppClients(),
    history: createMemoryHistory({ initialEntries: [pathname] }),
    routeTree,
    trailingSlash: "preserve",
  })
  return router.buildLocation(link).href
}

describe("appDestinationLink", () => {
  // The sidebar's Files link once took the rest of a missing page's URL,
  // /database/<id>, and opened /app/<id>/files/database/<id>.
  it.each([
    ["a missing page", "/missing/741c8f785227"],
    ["another App's folder", "/app/0123456789ab/files/data/images/"],
    ["a database's page", "/db/741c8f785227/info"],
  ])("opens the App folder's top from %s", (_, pathname) => {
    expect(hrefFrom(pathname, appDestinationLink("files", appId))).toBe(
      `/app/${appId}/files`
    )
  })

  it("opens the App's other pages by its ID alone", () => {
    expect(
      hrefFrom("/missing/741c8f785227", appDestinationLink("logs", appId))
    ).toBe(`/app/${appId}/logs`)
  })
})
