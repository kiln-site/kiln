import * as React from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { FileCode2, Link2, LoaderCircle } from "lucide-react"

import { Button } from "@workspace/ui/components/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@workspace/ui/components/dialog"
import { showToast } from "@workspace/ui/components/sonner"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip"

import { shortCommit } from "@/components/app/app-deployment-presentation"
import type { App } from "@/components/app/app-presentation"
import { appConfigQueryOptions, queryKeys } from "@/lib/query-options"
import { followAppKilnFile, unfollowAppKilnFile } from "@/server/kiln-file"

// The Kiln file in an App's profile: the one it follows, with the way to
// stop, or the way to start following the one in its repository.

type AppConfigData = Awaited<
  ReturnType<NonNullable<ReturnType<typeof appConfigQueryOptions>["queryFn"]>>
>

// The same object until either changes, so the profile renders only then.
const followed = ({ config, kilnFile }: AppConfigData) => ({
  canFollow: config.sourceType === "github",
  commit: kilnFile?.commit ?? "",
  path: kilnFile?.path ?? null,
})

/**
 * For whoever manages an App that deploys from a repository: what Kiln
 * file it follows, and following or no longer following it.
 */
export function AppKilnFileControl({ app }: { app: App }) {
  const queryClient = useQueryClient()
  const [confirming, setConfirming] = React.useState(false)
  const { data } = useQuery({
    ...appConfigQueryOptions(app.relayId, app.id),
    select: followed,
  })
  const path = data?.path ?? null
  const changed = () =>
    Promise.all([
      queryClient.invalidateQueries({
        queryKey: queryKeys.apps.config(app.relayId, app.id),
      }),
      queryClient.invalidateQueries({ queryKey: ["app-deployments"] }),
    ])
  const change = useMutation({
    mutationFn: async () => {
      const input = { data: { appId: app.id, relayId: app.relayId } }
      if (path !== null) {
        await unfollowAppKilnFile(input)
        return { message: `${app.name} no longer follows ${path}` }
      }
      const started = await followAppKilnFile(input)
      return started.deployError
        ? {
            message: `Following ${started.path}, but it wasn't deployed: ${started.deployError}`,
            warning: true,
          }
        : { message: `Following ${started.path}; deploying` }
    },
    onError: (error) => showToast({ message: error.message, type: "error" }),
    onSuccess: async (done) => {
      showToast({
        message: done.message,
        type: "warning" in done ? "warning" : "success",
      })
      setConfirming(false)
      await changed()
    },
  })
  if (!data || (path === null && !data.canFollow)) return null
  return (
    <>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            aria-label={
              path === null ? "Follow Kiln file" : `Follows ${path}`
            }
            className="min-w-0 text-muted-foreground"
            onClick={() => setConfirming(true)}
          >
            {path === null ? <Link2 /> : <FileCode2 />}
            <span className="hidden truncate @3xl:inline">
              {path ?? "Follow Kiln file"}
            </span>
            {path !== null && data.commit ? (
              <span className="hidden font-mono text-xs @3xl:inline">
                {shortCommit(data.commit)}
              </span>
            ) : null}
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom">
          {path === null
            ? "Have the Kiln file in its repository set its settings"
            : `Its settings follow ${path} in its repository`}
        </TooltipContent>
      </Tooltip>
      {confirming ? (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!change.isPending) setConfirming(open)
          }}
        >
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>
                {path === null
                  ? "Follow its Kiln file?"
                  : `Stop following ${path}?`}
              </DialogTitle>
              <DialogDescription>
                {path === null
                  ? `Each deploy of ${app.name} reads the Kiln file at the top of its repository again, and the settings that sets become the file's: they are changed there, not here. The rest stays yours. It deploys now, and can stop following the file later.`
                  : `${app.name} stays as it is, and every setting ${path} set becomes yours to change here. Its deploys stop reading the file. It can follow the file again later.`}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button
                disabled={change.isPending}
                type="button"
                variant="ghost"
                onClick={() => setConfirming(false)}
              >
                Cancel
              </Button>
              <Button
                disabled={change.isPending}
                type="button"
                onClick={() => change.mutate()}
              >
                {change.isPending ? (
                  <LoaderCircle className="animate-spin" />
                ) : path === null ? (
                  <Link2 />
                ) : null}
                {path === null ? "Follow and deploy" : "Stop following"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </>
  )
}
