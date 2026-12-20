import type { QueryClient } from "@tanstack/react-query"
import type { ResourceType } from "@workspace/contracts"

import {
  resourceWebHostnamesQueryOptions,
  tunnelsQueryOptions,
  webRoutesQueryOptions,
} from "@/lib/query-options"
import { renderRead } from "@/lib/render-reads"

// Start the Routes table alongside the workspace. A slow Relay can keep
// streaming its answer without blocking the rest of the document.
export function startNetworkPageReads(
  queryClient: QueryClient,
  resourceType: Exclude<ResourceType, "instance">,
  { id, relayId }: { id: string; relayId: string }
) {
  void queryClient.prefetchQuery(renderRead("tunnels", tunnelsQueryOptions()))
  void queryClient.prefetchQuery(
    renderRead(
      "hostnames",
      resourceWebHostnamesQueryOptions(relayId, resourceType, id)
    )
  )
  if (resourceType === "app") {
    void queryClient.prefetchQuery(
      renderRead(
        "web-routes",
        webRoutesQueryOptions({ relayId, resourceId: id, resourceType })
      )
    )
  }
}
