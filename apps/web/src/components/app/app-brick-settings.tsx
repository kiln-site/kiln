import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { LoaderCircle, Lock, Rocket, Settings2, Undo2 } from "lucide-react"
import { brickInputSensitive } from "@workspace/contracts/brick-recipe"
import type { BrickVariableValue } from "@workspace/contracts/relay-instance"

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
import { GatewayName } from "@/components/app/destinations"
import { BrickVariableField } from "@/components/brick-variable-fields"
import { appBrickSettingsQueryOptions } from "@/lib/query-options"
import type {
  AppBrickSettingLock,
  AppBrickSettingView,
} from "@/server/app-brick-settings.server"

type Draft = Record<string, BrickVariableValue | undefined>

/**
 * The questions an App's Brick asked when it was installed, to answer again
 * while it follows the Brick. Nothing for a Brick with none to change.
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
  // One it could change after an update still shows, to say so.
  if (
    !settings?.some(
      ({ lock }) => lock === null || lock === "revision" || lock === "kiln-file"
    )
  ) {
    return null
  }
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

const lockReasons: Record<AppBrickSettingLock, string> = {
  group: "Set at install for the whole group.",
  init: "Set at install.",
  "kiln-file": "Set by this App's Kiln file.",
  port: "Set at install. Change where it's served on the Network page.",
  revision: "Update the App's Brick to change this.",
  storage: "Set at install. Changing it would mean moving the data.",
}

function shownValue({ input, value }: AppBrickSettingView) {
  if (brickInputSensitive(input)) return "••••••••"
  if (value === undefined || value === "") return "Not set"
  if (typeof value === "boolean") return value ? "On" : "Off"
  return input.destination ? (
    <GatewayName value={String(value)} />
  ) : (
    String(value)
  )
}

// A question that shows its answer rather than a field to change it with.
function SettingRow({
  action,
  note,
  setting,
}: {
  action?: React.ReactNode
  note: React.ReactNode
  setting: AppBrickSettingView
}) {
  return (
    <div className="type-label space-y-1.5 text-muted-foreground">
      <p>{setting.input.label}</p>
      <div className="flex min-h-8 items-center gap-2 rounded-lg border border-dashed border-border/60 px-2.5 py-1 text-xs">
        <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
          {shownValue(setting)}
        </span>
        {action ?? <Lock aria-hidden className="size-3.5 shrink-0" />}
      </div>
      <p className="type-meta font-normal">{note}</p>
    </div>
  )
}

// Passed just its own answer, so typing in one doesn't render the others.
const Setting = React.memo(function Setting({
  changed,
  disabled,
  setDraft,
  setting,
  value,
}: {
  /** Whether it is answered again here, a secret's once it is replaced. */
  changed: boolean
  disabled: boolean
  setDraft: React.Dispatch<React.SetStateAction<Draft>>
  setting: AppBrickSettingView
  value: BrickVariableValue | undefined
}) {
  const { input, lock } = setting
  const { key } = input
  if (lock !== null) {
    return <SettingRow note={lockReasons[lock]} setting={setting} />
  }
  const secret = brickInputSensitive(input)
  if (secret && !changed) {
    return (
      <SettingRow
        action={
          <Button
            disabled={disabled}
            size="xs"
            type="button"
            variant="outline"
            onClick={() =>
              setDraft((current) => ({ ...current, [key]: undefined }))
            }
          >
            Replace
          </Button>
        }
        note={input.help}
        setting={setting}
      />
    )
  }
  return (
    <div className="space-y-1.5">
      <BrickVariableField
        definition={input}
        disabled={disabled}
        name={key}
        value={value}
        onChange={(next) =>
          setDraft((current) => ({ ...current, [key]: next }))
        }
      />
      {secret ? (
        <Button
          disabled={disabled}
          size="xs"
          type="button"
          variant="ghost"
          onClick={() =>
            setDraft(({ [key]: _replaced, ...current }) => current)
          }
        >
          <Undo2 />
          Keep the current one
        </Button>
      ) : null}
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
  brick,
  onClose,
  settings,
}: {
  app: App
  brick: string
  onClose: () => void
  settings: ReadonlyArray<AppBrickSettingView>
}) {
  // Only what was answered here, so an answer saved elsewhere meanwhile
  // stays.
  const [draft, setDraft] = React.useState<Draft>({})
  const save = useAppBrickSettingsSave(app)
  const pending = save.isPending ? save.variables.next : null
  const deploying =
    appRelayAvailable(app) && app.deployment?.state === "running"
  // A field left empty and an answer never given are the same.
  const differs = ({ input, value }: AppBrickSettingView) =>
    Object.hasOwn(draft, input.key) &&
    (brickInputSensitive(input) || (draft[input.key] ?? "") !== (value ?? ""))
  const changed = settings.filter(differs)
  return (
    <Dialog open onOpenChange={(open) => !open && !save.isPending && onClose()}>
      <DialogContent className="flex flex-col overflow-hidden sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Configure {app.name}</DialogTitle>
          <DialogDescription>
            Changes apply on the next deploy and are kept when {brick} updates.
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex min-h-0 min-w-0 flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault()
            // The button pressed; Enter in a field saves.
            const { submitter } = event.nativeEvent as SubmitEvent
            const next: SaveNext =
              submitter?.getAttribute("value") === "deploy" ? "deploy" : "stay"
            save.mutate(
              {
                next,
                settings: Object.fromEntries(
                  changed.map(({ input }) => [
                    input.key,
                    draft[input.key] ?? null,
                  ])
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
              return (
                <Setting
                  key={key}
                  changed={differs(setting)}
                  disabled={save.isPending}
                  setDraft={setDraft}
                  setting={setting}
                  value={Object.hasOwn(draft, key) ? draft[key] : setting.value}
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
