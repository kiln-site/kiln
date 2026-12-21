// First, so its mark precedes every other module's initialization.
import "@/lib/modules-start"
import { scan } from "react-scan"

import { StrictMode, startTransition } from "react"
import {
  Await,
  RouterContextProvider,
  type AnyRouter,
} from "@tanstack/react-router"
import { hydrateStart } from "@tanstack/react-start/client"
import { hydrateRoot } from "react-dom/client"

import { AppRouterApplication } from "@/components/app-router-application"
import {
  startBrowserTelemetry,
  trackBrowserRoute,
} from "@/lib/browser-telemetry"
import { createRenderAudit } from "@/lib/render-audit"
import { watchPageCost } from "@/lib/page-cost"
import { markPageStartup } from "@/lib/page-timing"

markPageStartup("client_entry")
watchPageCost()
startBrowserTelemetry()

if (
  import.meta.env.DEV &&
  import.meta.env.VITE_REACT_SCAN &&
  typeof window !== "undefined"
) {
  const { audit, onRender } = createRenderAudit()
  window.__hearthRenderAudit = audit
  scan({
    enabled: false,
    onRender,
    showToolbar: true,
  })
}

let hydrationPromise: Promise<AnyRouter> | undefined

function HearthStartClient() {
  if (!hydrationPromise) {
    markPageStartup("router_start")
    hydrationPromise = hydrateStart().then((router) => {
      markPageStartup("router_ready")
      trackBrowserRoute(router)
      return router
    })
  }

  return (
    <Await promise={hydrationPromise}>
      {(router) => {
        // React is about to hydrate the document's elements; only the
        // first render counts.
        markPageStartup("hydrate_start")
        return (
          <RouterContextProvider router={router}>
            <AppRouterApplication />
          </RouterContextProvider>
        )
      }}
    </Await>
  )
}

startTransition(() => {
  hydrateRoot(
    document,
    <StrictMode>
      <HearthStartClient />
    </StrictMode>
  )
})
