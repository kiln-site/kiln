import * as React from "react"
import {
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query"
import { FileCode2, Link2, LoaderCircle, TriangleAlert } from "lucide-react"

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
import { appKilnFileQueryOptions, queryKeys } from "@/lib/query-options"
import { followAppKilnFile } from "@/server/kiln-file"
import type { AppKilnFileView } from "@/server/kiln-file.server"

// The Kiln file in an App's profile: the one it follows, with the way to
// its questions, and the way to start following one.

// Loaded when it's first reached for, so the profile doesn't carry it.
const loadDialog = () => import("@/components/app/app-kiln-file-dialog")
const AppKilnFileDialog = React.lazy(() =>
  loadDialog().then((module) => ({ default: module.AppKilnFileDialog }))
)
const warmDialog = () => void loadDialog()

/** What changes with an App's Kiln file, to read again once it has. */
export function invalidateAppKilnFile(
  queryClient: QueryClient,
  app: { id: string; relayId: string }
) {
  return Promise.all([
    queryClient.invalidateQueries({
      queryKey: queryKeys.apps.config(app.relayId, app.id),
    }),
    queryClient.invalidateQueries({
      queryKey: queryKeys.kilnFile.app(app.relayId, app.id),
    }),
    queryClient.invalidateQueries({ queryKey: ["app-deployments"] }),
  ])
}

// What about the file needs seeing to, which its line says without the
// dialog being opened.
function kilnFileAttention(view: AppKilnFileView | null) {
  if (view?.waiting) {
    return {
      detail: "A deployment is waiting for an answer",
      label: "Answer needed",
    }
  }
  return view?.problem ? { detail: view.problem, label: "Problem" } : null
}

/**
 * The Kiln file an App follows, as its profile's Brick line: its path and
 * the commit it was last applied at. Whoever manages the App opens its
 * questions from it, and is told here when a deployment waits for one.
 */
export function AppKilnFileLine({
  app,
  canManage,
  file,
}: {
  app: App
  canManage: boolean
  file: { commit: string; path: string }
}) {
  const [open, setOpen] = React.useState(false)
  const { data: attention = null } = useQuery({
    ...appKilnFileQueryOptions(app.relayId, app.id),
    enabled: canManage,
    select: kilnFileAttention,
  })
  const show = () => {
    warmDialog()
    setOpen(true)
  }
  return (
    <div className="mt-1 flex h-5 min-w-0 items-center gap-1.5 overflow-hidden text-sm font-medium">
      {canManage ? (
        <Button
          type="button"
          size="xs"
          variant="outline"
          className="min-w-0"
          title={`The Kiln file it follows, ${file.path}`}
          onPointerEnter={warmDialog}
          onFocus={warmDialog}
          onClick={show}
        >
          <FileCode2 />
          <span className="truncate">{file.path}</span>
        </Button>
      ) : (
        <>
          <FileCode2 className="size-4 shrink-0 text-muted-foreground" />
          <span className="truncate">{file.path}</span>
        </>
      )}
      {file.commit ? (
        <span
          className="min-w-0 truncate font-mono text-xs font-normal text-muted-foreground"
          title={`Last applied at ${file.commit}`}
        >
          {shortCommit(file.commit)}
        </span>
      ) : null}
      {attention ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              size="xs"
              variant="outline"
              aria-label={attention.label}
              className="shrink-0 border-amber-400/40 text-amber-400 hover:text-amber-400 light:text-amber-700 light:hover:text-amber-700"
              onClick={show}
            >
              <TriangleAlert />
              <span className="hidden @3xl:inline">{attention.label}</span>
            </Button>
          </TooltipTrigger>
          <TooltipContent side="bottom" className="max-w-72">
            {attention.detail}
          </TooltipContent>
        </Tooltip>
      ) : null}
      {open ? (
        <React.Suspense fallback={null}>
          <AppKilnFileDialog app={app} onOpenChange={setOpen} />
        </React.Suspense>
      ) : null}
    </div>
  )
}

/**
 * Has an App that deploys from a repository follow the Kiln file there,
 * once that is confirmed: its next deploy takes what the file sets.
 */
export function AppKilnFileFollowButton({ app }: { app: App }) {
  const queryClient = useQueryClient()
  const [confirming, setConfirming] = React.useState(false)
  const follow = useMutation({
    mutationFn: () =>
      followAppKilnFile({ data: { appId: app.id, relayId: app.relayId } }),
    onError: (error) => showToast({ message: error.message, type: "error" }),
    onSuccess: async ({ deployError, path }) => {
      showToast(
        deployError
          ? {
              message: `Following ${path}, but it wasn't deployed: ${deployError}`,
              type: "warning",
            }
          : { message: `Following ${path}; deploying`, type: "success" }
      )
      setConfirming(false)
      await invalidateAppKilnFile(queryClient, app)
    },
  })
  return (
    <>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            aria-label="Follow Kiln file"
            className="text-muted-foreground"
            onClick={() => setConfirming(true)}
          >
            <Link2 />
            <span className="hidden @3xl:inline">Follow Kiln file</span>
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom">
          Have the Kiln file in its repository set it up
        </TooltipContent>
      </Tooltip>
      {confirming ? (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!follow.isPending) setConfirming(open)
          }}
        >
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>Follow its Kiln file?</DialogTitle>
              <DialogDescription>
                Each deploy of {app.name} reads the Kiln file at the top of its
                repository again, and what that sets becomes the file&apos;s:
                variables, start command, health check, volumes, mounted files,
                domains, limits and published ports. The rest stays yours. It
                deploys now, and can stop following the file later.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button
                disabled={follow.isPending}
                type="button"
                variant="ghost"
                onClick={() => setConfirming(false)}
              >
                Cancel
              </Button>
              <Button
                disabled={follow.isPending}
                type="button"
                onClick={() => follow.mutate()}
              >
                {follow.isPending ? (
                  <LoaderCircle className="animate-spin" />
                ) : (
                  <Link2 />
                )}
                Follow and deploy
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </>
  )
}
