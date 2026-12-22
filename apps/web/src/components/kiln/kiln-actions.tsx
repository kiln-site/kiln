import { useMutation, useQueryClient } from "@tanstack/react-query"
import { LoaderCircle, Wrench } from "lucide-react"

import { Button } from "@workspace/ui/components/button"
import { showToast } from "@workspace/ui/components/sonner"

import { InfraSyncButton } from "@/components/infra-sync-button"
import { messageFrom } from "@/lib/error-message"
import { queryKeys } from "@/lib/query-options"
import { runKilnPlatformAction } from "@/server/platform"

export function KilnRefreshButton() {
  const queryClient = useQueryClient()
  return (
    <InfraSyncButton
      label="Refresh Kiln's services"
      sync={() =>
        queryClient.invalidateQueries({ queryKey: queryKeys.kilnPlatform.all })
      }
    />
  )
}

// Recreates whatever is missing and starts whatever stopped.
export function KilnRepairButton({ relayId }: { relayId: string }) {
  const queryClient = useQueryClient()
  const repair = useMutation({
    mutationFn: () =>
      runKilnPlatformAction({ data: { action: "repair", relayId } }),
    onError: (cause) =>
      showToast({
        type: "error",
        message: messageFrom(cause, "Couldn't repair Kiln's services."),
      }),
    onSuccess: (status) => {
      showToast({
        type: status.issue ? "info" : "success",
        message: status.issue ?? "Kiln's services are running",
      })
    },
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: queryKeys.kilnPlatform.all }),
  })
  return (
    <Button
      disabled={repair.isPending}
      size="sm"
      type="button"
      variant="outline"
      onClick={() => repair.mutate()}
    >
      {repair.isPending ? (
        <LoaderCircle className="animate-spin" />
      ) : (
        <Wrench />
      )}
      Repair
    </Button>
  )
}
