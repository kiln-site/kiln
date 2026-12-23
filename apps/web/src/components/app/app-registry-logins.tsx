import * as React from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { KeyRound, LoaderCircle } from "lucide-react"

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

import type { App } from "@/components/app/app-presentation"
import {
  RegistryLoginField,
  useRegistryLoginPicks,
} from "@/components/registries/registry-login-field"
import {
  appConfigQueryOptions,
  appRegistryLoginsQueryOptions,
  queryKeys,
} from "@/lib/query-options"
import { updateAppRegistryLogins } from "@/server/registry-logins"

/** Saves which registry logins an App pulls its images with. */
export function useSaveAppRegistryLogins(app: Pick<App, "id" | "relayId">) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (registryLogins: string[]) =>
      updateAppRegistryLogins({
        data: { appId: app.id, registryLogins, relayId: app.relayId },
      }),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: queryKeys.registryLogins.all }),
  })
}

/**
 * Picks the registry logins of an App that follows a Brick. What it deploys
 * is its Brick's to say, so it has no Configure to pick them in.
 */
export function AppRegistryLoginsButton({ app }: { app: App }) {
  const [open, setOpen] = React.useState(false)
  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="outline"
        onClick={() => setOpen(true)}
      >
        <KeyRound />
        Registry logins
      </Button>
      {open ? (
        <AppRegistryLoginsDialog app={app} onClose={() => setOpen(false)} />
      ) : null}
    </>
  )
}

function AppRegistryLoginsDialog({
  app,
  onClose,
}: {
  app: App
  onClose: () => void
}) {
  const { data: saved } = useQuery(
    appRegistryLoginsQueryOptions(app.relayId, app.id)
  )
  const { data: image = "" } = useQuery({
    ...appConfigQueryOptions(app.relayId, app.id),
    select: ({ config }) => (config.sourceType === "image" ? config.image : ""),
  })
  const picks = useRegistryLoginPicks({
    relayId: app.relayId,
    saved,
    typedImage: "",
  })
  const save = useSaveAppRegistryLogins(app)
  return (
    <Dialog open onOpenChange={(open) => !open && !save.isPending && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Registry logins</DialogTitle>
          <DialogDescription>
            {app.name} pulls its images with these from its next deploy.
          </DialogDescription>
        </DialogHeader>
        <RegistryLoginField
          disabled={save.isPending || saved === undefined}
          image={image}
          picks={picks}
          relayId={app.relayId}
        />
        {save.error ? (
          <p role="alert" className="text-xs text-destructive">
            {save.error.message}
          </p>
        ) : null}
        <DialogFooter>
          <Button
            disabled={save.isPending}
            type="button"
            variant="ghost"
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button
            disabled={!picks.changed || save.isPending}
            type="button"
            onClick={() =>
              save.mutate(picks.ids, {
                onSuccess: () => {
                  showToast({
                    message:
                      "Registry logins saved. They apply on the next deploy.",
                    type: "success",
                  })
                  onClose()
                },
              })
            }
          >
            {save.isPending ? <LoaderCircle className="animate-spin" /> : null}
            Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
