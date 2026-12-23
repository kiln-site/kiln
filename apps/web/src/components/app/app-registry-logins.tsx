import * as React from "react"
import { useQuery } from "@tanstack/react-query"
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
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip"

import { useAppConfigSave } from "@/components/app/app-config-dialogs"
import type { App } from "@/components/app/app-presentation"
import {
  RegistryLoginField,
  useRegistryLoginPicks,
} from "@/components/registries/registry-login-field"
import {
  appConfigQueryOptions,
  appRegistryLoginsQueryOptions,
} from "@/lib/query-options"

/**
 * Picks the registry logins of an App that follows a Brick. What it deploys
 * is its Brick's to say, so it has no Configure to pick them in.
 */
export function AppRegistryLoginsButton({ app }: { app: App }) {
  const [open, setOpen] = React.useState(false)
  return (
    <>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            aria-label="Registry logins"
            size="icon-sm"
            type="button"
            variant="outline"
            onClick={() => setOpen(true)}
          >
            <KeyRound />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom">Registry logins</TooltipContent>
      </Tooltip>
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
  const save = useAppConfigSave(app)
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
          labelClassName="sr-only"
          picks={picks}
          relayId={app.relayId}
        />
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
              save.mutate(
                { config: {}, next: "stay", registryLogins: picks.ids },
                { onSuccess: onClose }
              )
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
