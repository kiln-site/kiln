import { createRouter as createTanStackRouter } from "@tanstack/react-router"
import { setupRouterSsrQueryIntegration } from "@tanstack/react-router-ssr-query"
import { createServerOnlyFn } from "@tanstack/react-start"

import {
  AppNotFoundPage,
  AppRouterErrorBoundary,
} from "@/components/app-error-page"
import { renderCollections } from "@/lib/db-ssr.server"
import { createAppQueryClient } from "@/lib/query-client"
import { trackServerTiming } from "@/lib/server-timing"
import { routeTree } from "./routeTree.gen"

const renderServerCollections = createServerOnlyFn(renderCollections)

export function getRouter() {
  const queryClient = createAppQueryClient()
  if (import.meta.env.SSR) trackServerTiming(queryClient)
  const router = createTanStackRouter({
    routeTree,
    context: { queryClient },

    scrollRestoration: true,
    trailingSlash: "preserve",
    defaultPreload: "intent",
    defaultPreloadStaleTime: 0,
    defaultStructuralSharing: true,
    defaultNotFoundComponent: AppNotFoundPage,
    disableGlobalCatchBoundary: true,
    InnerWrap: AppRouterErrorBoundary,
  })

  setupRouterSsrQueryIntegration({ queryClient, router })
  if (import.meta.env.SSR) renderServerCollections(router, queryClient)

  return router
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof getRouter>
  }
}
