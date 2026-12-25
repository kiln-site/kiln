import * as React from "react"
import { useQuery } from "@tanstack/react-query"

import { accessCapabilitiesQueryOptions } from "@/lib/query-options"

/**
 * Why there's little to do on a Relay, or on what runs there, while its
 * workspace is over its limit: its pages otherwise only miss their controls.
 * What runs on several can still be changed while one of them isn't.
 */
export function ReadOnlyRelayNotice({
  relayId,
}: {
  /** The Relay a page is about, or every one, once they're known. */
  relayId: string | ReadonlyArray<string> | undefined
}) {
  const select = React.useCallback(
    (capabilities: { readOnlyRelayIds: ReadonlyArray<string> }) => {
      const ids = [relayId ?? []].flat()
      return (
        ids.length > 0 &&
        ids.every((id) => capabilities.readOnlyRelayIds.includes(id))
      )
    },
    [relayId]
  )
  const { data: readOnly = false } = useQuery({
    ...accessCapabilitiesQueryOptions(),
    select,
  })
  return readOnly ? (
    <p className="mx-2 mt-2 border border-amber-400/25 bg-amber-400/8 px-3 py-2 text-xs text-amber-200 max-md:mx-0 max-md:border-x-0 light:text-amber-800">
      <span className="font-semibold">Read-only.</span> Whoever runs this Relay
      has more Relays than they may, so nothing here can be changed until
      they're back within their limit. Whatever is running keeps running.
    </p>
  ) : null
}
