import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { LoaderCircle, Rocket, Settings2 } from "lucide-react"
import {
  brickInputSensitive,
  type BrickInputValue,
} from "@workspace/contracts/brick-recipe"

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
import type {
  AppBrickSetting,
  AppBrickSettings,
} from "@/server/app-brick-settings.server"

type Draft = Readonly<Record<string, BrickInputValue | undefined>>

/**
 * Changes the answers an App gave the Brick it follows, where the Brick lets
 * them change. Nothing for one that lets none.
 */
export function AppBrickSettingsButton({
  app,
  brick,
}: {
  app: App
  brick: string
}) {
  const { data } = useQuery(appBrickSettingsQueryOptions(app.relayId, app.id))
  const [open, setOpen] = React.useState(false)
  if (!data || (data.settings.length === 0 && !data.behind)) return null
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
          behind={data.behind}
          brick={brick}
          settings={data.settings}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  )
}

// Passed just its own answer, so typing in one doesn't render the others.
const Setting = React.memo(function Setting({
  changed,
  disabled,
  setDraft,
  setting: { input, value: saved },
  value,
}: {
  changed: boolean
  disabled: boolean
  setDraft: React.Dispatch<React.SetStateAction<Draft>>
  setting: AppBrickSetting
  value: BrickInputValue | undefined
}) {
  const { key } = input
  return (
    <div className="space-y-1.5">
      <BrickVariableField
        // A secret isn't shown, so a blank one stands. Any other is needed.
        definition={
          brickInputSensitive(input)
            ? { ...input, optional: true }
            : { ...input, optional: false }
        }
        description={
          brickInputSensitive(input)
            ? "Leave blank to keep the current one."
            : undefined
        }
        disabled={disabled}
        name={key}
        value={value}
        // A field says its value again when it is left, which answers nothing:
        // kept, it would undo what someone else saves meanwhile.
        onChange={(next) =>
          setDraft(({ [key]: _answered, ...others }) =>
            (next ?? "") === (saved ?? "") ? others : { ...others, [key]: next }
          )
        }
      />
      {changed && input.warning ? (
        <p
          className="text-xs text-amber-300 light:text-amber-700"
          role="status"
        >
          {input.warning}
        </p>
      ) : null}
    </div>
  )
})

function AppBrickSettingsDialog({
  app,
  behind,
  brick,
  onClose,
  settings,
}: AppBrickSettings & {
  app: App
  brick: string
  onClose: () => void
}) {
  // Only what was answered here, so an answer saved elsewhere meanwhile
  // stays.
  const [draft, setDraft] = React.useState<Draft>({})
  const save = useAppBrickSettingsSave(app)
  const pending = save.isPending ? save.variables.next : null
  const deploying =
    appRelayAvailable(app) && app.deployment?.state === "running"
  const canDeploy = app.permissions.includes("instance.deploy")
  const unchanged = Object.keys(draft).length === 0
  return (
    <Dialog open onOpenChange={(open) => !open && !save.isPending && onClose()}>
      <DialogContent className="flex flex-col overflow-hidden sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Configure {app.name}</DialogTitle>
          <DialogDescription>
            {behind
              ? `Update ${brick} to its newest revision first, under Updates on this page.`
              : `Changes apply on the next deploy and are kept when ${brick} updates.`}
          </DialogDescription>
        </DialogHeader>
        {behind ? null : (
          <form
            className="flex min-h-0 min-w-0 flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault()
              // The button pressed; Enter in a field saves.
              const { submitter } = event.nativeEvent as SubmitEvent
              const next: SaveNext =
                submitter?.getAttribute("value") === "deploy"
                  ? "deploy"
                  : "stay"
              save.mutate(
                {
                  next,
                  settings: Object.fromEntries(
                    Object.entries(draft).flatMap(([key, value]) =>
                      value === undefined ? [] : [[key, value]]
                    )
                  ),
                },
                { onSuccess: onClose }
              )
            }}
          >
            {/* Only the questions scroll, so Save stays in reach. */}
            <div className="-mx-5 flex min-h-0 flex-col gap-4 overflow-y-auto overscroll-contain px-5 py-1">
              {settings.map((setting) => {
                const { key } = setting.input
                const changed = Object.hasOwn(draft, key)
                return (
                  <Setting
                    key={key}
                    changed={changed}
                    disabled={save.isPending}
                    setDraft={setDraft}
                    setting={setting}
                    value={changed ? draft[key] : setting.value}
                  />
                )
              })}
            </div>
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
                disabled={save.isPending || unchanged}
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
                disabled={
                  save.isPending || unchanged || deploying || !canDeploy
                }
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
        )}
      </DialogContent>
    </Dialog>
  )
}
