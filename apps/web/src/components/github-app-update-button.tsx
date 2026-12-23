import * as React from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { RefreshCw } from "lucide-react"

import { Button } from "@workspace/ui/components/button"
import { showToast } from "@workspace/ui/components/sonner"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip"

import { updateGitHubApp } from "@/server/github-sync"
import type { GitHubAppUpdate } from "@/server/github-sync.server"

/**
 * Has Kiln check a source's GitHub App now, as it does when it starts: where
 * its pushes go, whether it's still installed, and what it can read.
 */
export const GitHubAppUpdateButton = React.memo(function GitHubAppUpdateButton({
  sourceId,
  ...button
}: {
  sourceId: string
} & Pick<
  React.ComponentProps<typeof Button>,
  "aria-label" | "className" | "size" | "variant"
>) {
  const queryClient = useQueryClient()
  const update = useMutation({
    mutationFn: () => updateGitHubApp({ data: { id: sourceId } }),
    onSuccess: async (result) => {
      showToast(updateToast(result))
      // Its repositories, branches and folders too, which only GitHub knows.
      await queryClient.invalidateQueries({ queryKey: ["github-sync"] })
    },
    onError: (cause) =>
      showToast({
        type: "error",
        message: "Could not update the GitHub App",
        description: cause.message,
      }),
  })
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          aria-label="Update GitHub App"
          {...button}
          aria-busy={update.isPending}
          disabled={update.isPending}
          type="button"
          onClick={() => update.mutate()}
        >
          <RefreshCw className={update.isPending ? "animate-spin" : ""} />
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom">Update GitHub App</TooltipContent>
    </Tooltip>
  )
})

function updateToast({
  installation,
  pushes,
}: GitHubAppUpdate): Parameters<typeof showToast>[0] {
  if (installation !== "installed") {
    return {
      type: "error",
      message:
        installation === "missing"
          ? "The GitHub App isn’t installed on an account"
          : "The GitHub App is suspended on GitHub",
    }
  }
  return {
    type: "success",
    message:
      pushes === "moved" ? "GitHub App updated" : "GitHub App is up to date",
    description:
      pushes === "polled"
        ? "Kiln checks for new commits every minute."
        : "Kiln is checking for pushes it missed.",
  }
}
