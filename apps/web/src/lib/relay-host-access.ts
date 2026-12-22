import { getRelayHostAccess } from "@/server/relay-host"

/** Whether the Relay allows host access, and the state of its host files. */
export function relayHostAccessQueryOptions(relayId: string) {
  return {
    queryKey: ["relay-host-access", relayId],
    queryFn: () => getRelayHostAccess({ data: { relayId } }),
    retry: false,
    staleTime: 30_000,
  }
}
