import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { LoaderCircle, Rocket, Settings2 } from "lucide-react"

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
  useAppBrickSettingsSave,
  type SaveNext,
} from "@/components/app/app-config-dialogs"
import { appRelayAvailable, type App } from "@/components/app/app-presentation"
import { BrickVariableField } from "@/components/brick-variable-fields"
import { appBrickSettingsQueryOptions } from "@/lib/query-options"
import type { getAppBrickSettings } from "@/server/apps"

type Settings = Awaited<ReturnType<typeof getAppBrickSettings>>

/**
 * Changes the answers of its Brick an App can change while it follows it,
 * such as how long it keeps data. Nothing for a Brick that has none.
 */
export function AppBrickSettingsButton({
  app,
  brick,
}: {
  app: App
  brick: string
}) {
  const { data: settings } = useQuery(
    appBrickSettingsQueryOptions(app.relayId, app.id)
  )
  const [open, setOpen] = React.useState(false)
  if (!settings?.length) return null
  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="outline"
        onClick={() => setOpen(true)}
      >
        <Settings2 />
        Configure
      </Button>
      {open ? (
        <AppBrickSettingsDialog
          app={app}
          brick={brick}
          settings={settings}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  )
}

function AppBrickSettingsDialog({
  app,
  brick,
  onClose,
  settings,
}: {
  app: App
  brick: string
  onClose: () => void
  settings: Settings
}) {
  // Only what was changed here, so a value saved elsewhere meanwhile stays.
  const [draft, setDraft] = React.useState<Record<string, number | undefined>>(
    {}
  )
  const save = useAppBrickSettingsSave(app)
  const pending = save.isPending ? save.variables.next : null
  const deploying =
    appRelayAvailable(app) && app.deployment?.state === "running"
  const valueOf = ({ input, value }: Settings[number]) =>
    Object.hasOwn(draft, input.key) ? draft[input.key] : value
  const changed = settings.flatMap((setting) => {
    const value = valueOf(setting)
    return value === undefined || value === setting.value
      ? []
      : [[setting.input.key, value] as const]
  })
  const lowered = settings.some((setting) => {
    const value = valueOf(setting)
    return value !== undefined && value < setting.value
  })
  return (
    <Dialog open onOpenChange={(open) => !open && !save.isPending && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Configure {app.name}</DialogTitle>
          <DialogDescription>
            Changes apply on the next deploy and are kept when {brick} updates.
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault()
            // The button pressed; Enter in a field saves.
            const { submitter } = event.nativeEvent as SubmitEvent
            const next: SaveNext =
              submitter?.getAttribute("value") === "deploy" ? "deploy" : "stay"
            save.mutate(
              { next, settings: Object.fromEntries(changed) },
              { onSuccess: onClose }
            )
          }}
        >
          {settings.map((setting) => (
            <BrickVariableField
              key={setting.input.key}
              definition={setting.input}
              disabled={save.isPending}
              name={setting.input.key}
              value={valueOf(setting)}
              onChange={(value) =>
                setDraft((current) => ({
                  ...current,
                  [setting.input.key]:
                    typeof value === "number" ? value : undefined,
                }))
              }
            />
          ))}
          {lowered ? (
            <p className="text-xs text-destructive" role="status">
              Lowering a retention or storage limit permanently deletes the data
              past it once this deploys.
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
              disabled={save.isPending || changed.length === 0}
              type="submit"
              value="stay"
              variant="outline"
            >
              {pending === "stay" ? (
                <LoaderCircle className="animate-spin" />
              ) : null}
              Save
            </Button>
            <Button
              disabled={save.isPending || changed.length === 0 || deploying}
              type="submit"
              value="deploy"
            >
              {pending === "deploy" ? (
                <LoaderCircle className="animate-spin" />
              ) : (
                <Rocket />
              )}
              {app.containers.length > 0
                ? "Save and redeploy"
                : "Save and deploy"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
