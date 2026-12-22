import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import {
  healthCheckDefaults,
  healthCheckSchema,
  sameHealthCheck,
  type HealthCheck,
} from "@workspace/contracts/health-check"
import type { AppConfig } from "@workspace/contracts"
import { LoaderCircle, Rocket } from "lucide-react"

import { Button } from "@workspace/ui/components/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@workspace/ui/components/dialog"
import { Input } from "@workspace/ui/components/input"
import { cn } from "@workspace/ui/lib/utils"

import {
  useAppConfigSave,
  type SaveNext,
} from "@/components/app/app-config-dialogs"
import type { App } from "@/components/app/app-presentation"
import { recoverPromise } from "@/effect/promise"
import { appConfigQueryOptions } from "@/lib/query-options"

type Kind = "command" | "default" | "http"

interface Draft {
  command: string
  http: string
  intervalSeconds: string
  kind: Kind
  port: string
  retries: string
  startPeriodSeconds: string
  timeoutSeconds: string
}

const timings = [
  { key: "intervalSeconds", label: "Every", unit: "seconds" },
  { key: "timeoutSeconds", label: "Time out after", unit: "seconds" },
  { key: "retries", label: "Unhealthy after", unit: "failures" },
  { key: "startPeriodSeconds", label: "Time to start", unit: "seconds" },
] as const

function draftOf(
  check: HealthCheck | undefined,
  port: number | undefined
): Draft {
  return {
    command: check && "command" in check ? check.command : "",
    http: check && "http" in check ? check.http : "/",
    intervalSeconds: timing(check, "intervalSeconds"),
    kind: !check ? "default" : "command" in check ? "command" : "http",
    port: String(check && "port" in check ? check.port : (port ?? "")),
    retries: timing(check, "retries"),
    startPeriodSeconds: timing(check, "startPeriodSeconds"),
    timeoutSeconds: timing(check, "timeoutSeconds"),
  }
}

// A blank one is the default, which the field shows as its placeholder.
function timing(
  check: HealthCheck | undefined,
  key: keyof typeof healthCheckDefaults
): string {
  const value = check?.[key]
  return value === undefined ? "" : String(value)
}

function readDraft(draft: Draft) {
  if (draft.kind === "default") {
    return { check: undefined, problem: null }
  }
  const timed = Object.fromEntries(
    timings.flatMap(({ key }) =>
      draft[key].trim() === "" ? [] : [[key, Number(draft[key])]]
    )
  )
  const read = healthCheckSchema.safeParse(
    draft.kind === "command"
      ? { command: draft.command.trim(), ...timed }
      : { http: draft.http.trim(), port: Number(draft.port), ...timed }
  )
  return read.success
    ? { check: read.data, problem: null }
    : { check: undefined, problem: draftProblem(draft) }
}

function draftProblem(draft: Draft): string {
  if (draft.kind === "command" && draft.command.trim() === "") {
    return "Enter a command to run in the container"
  }
  if (draft.kind === "http") {
    if (!draft.http.trim().startsWith("/")) return "Start the path with a slash"
    const port = Number(draft.port)
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      return "Enter the port the App listens on"
    }
  }
  return "Check the path and timings"
}

// How one of the App's containers is checked: as its image or Compose file
// says, or in place of that, by a request or a command.
export function AppHealthCheckDialog({
  app,
  compose,
  config,
  onOpenChange,
  port,
  service,
}: {
  app: App
  compose: boolean
  config: AppConfig
  onOpenChange: (open: boolean) => void
  /** A port the container says it listens on, to start from. */
  port: number | undefined
  service: string
}) {
  const saved = compose
    ? config.serviceHealthchecks[service]
    : config.healthcheck
  const [draft, setDraft] = React.useState(() => draftOf(saved, port))
  const [pending, setPending] = React.useState<SaveNext | null>(null)
  const save = useAppConfigSave(app)
  const { data: heldBy = null } = useQuery({
    ...appConfigQueryOptions(app.relayId, app.id),
    select: ({ brick, kilnFile }) =>
      compose
        ? null
        : kilnFile?.holds.includes("healthcheck")
          ? kilnFile.path
          : (brick?.name ?? null),
  })
  const editable = app.permissions.includes("app.manage") && heldBy === null
  const { check, problem } = readDraft(draft)
  const changed = !sameHealthCheck(check, saved)
  const canSave = editable && pending === null && problem === null && changed
  const update = (change: Partial<Draft>) =>
    setDraft((current) => ({ ...current, ...change }))
  const submit = async (next: SaveNext) => {
    if (!canSave) return
    setPending(next)
    const { [service]: _saved, ...others } = config.serviceHealthchecks
    const done = await recoverPromise(
      () =>
        save
          .mutateAsync({
            config: compose
              ? {
                  serviceHealthchecks: check
                    ? { ...others, [service]: check }
                    : others,
                }
              : { healthcheck: check },
            next,
          })
          .then(() => true),
      () => false
    )
    if (done) onOpenChange(false)
    else setPending(null)
  }

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[min(92dvh,52rem)] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {compose ? `Health check for ${service}` : "Health check"}
          </DialogTitle>
          <DialogDescription>
            A deploy switches to the new container once it passes, and you can
            be told when it stops passing.
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault()
            void submit("stay")
          }}
        >
          <div
            role="radiogroup"
            aria-label="Health check"
            className="grid gap-2 sm:grid-cols-3"
          >
            {(
              [
                [
                  "default",
                  "Default",
                  compose ? "From the Compose file" : "From the image",
                ],
                ["http", "HTTP", "Request a path"],
                ["command", "Command", "Run in the container"],
              ] as const
            ).map(([kind, label, detail]) => (
              <button
                key={kind}
                role="radio"
                aria-checked={draft.kind === kind}
                disabled={!editable}
                type="button"
                className={cn(
                  "flex flex-col gap-0.5 border px-3 py-2.5 text-left transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-60",
                  draft.kind === kind
                    ? "border-primary/60 bg-primary/10"
                    : "hover:bg-muted/40"
                )}
                onClick={() => update({ kind })}
              >
                <span className="text-[0.8125rem] font-medium">{label}</span>
                <span className="text-xs text-muted-foreground">{detail}</span>
              </button>
            ))}
          </div>
          {draft.kind === "http" ? (
            <div className="grid grid-cols-[1fr_7rem] gap-3">
              <CheckField label="Path">
                <Input
                  className="font-mono"
                  disabled={!editable}
                  placeholder="/health"
                  spellCheck={false}
                  value={draft.http}
                  onChange={(event) =>
                    update({ http: event.currentTarget.value })
                  }
                />
              </CheckField>
              <CheckField label="Port">
                <Input
                  className="font-mono"
                  disabled={!editable}
                  inputMode="numeric"
                  placeholder="3000"
                  value={draft.port}
                  onChange={(event) =>
                    update({ port: event.currentTarget.value })
                  }
                />
              </CheckField>
            </div>
          ) : draft.kind === "command" ? (
            <CheckField label="Command">
              <Input
                className="font-mono"
                disabled={!editable}
                placeholder="pg_isready -h 127.0.0.1"
                spellCheck={false}
                value={draft.command}
                onChange={(event) =>
                  update({ command: event.currentTarget.value })
                }
              />
            </CheckField>
          ) : (
            <p className="border border-dashed px-3 py-2.5 text-xs text-muted-foreground">
              {compose
                ? "Uses the service's healthcheck in the Compose file, or its image's own."
                : "Uses the image's own HEALTHCHECK. Without one, a container counts as ready once it stays up."}
            </p>
          )}
          {draft.kind === "default" ? null : (
            <>
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                {timings.map(({ key, label, unit }) => (
                  <CheckField key={key} label={label} hint={unit}>
                    <Input
                      className="font-mono"
                      disabled={!editable}
                      inputMode="numeric"
                      placeholder={String(healthCheckDefaults[key])}
                      value={draft[key]}
                      onChange={(event) =>
                        update({ [key]: event.currentTarget.value })
                      }
                    />
                  </CheckField>
                ))}
              </div>
              <p className="text-xs text-muted-foreground">
                {draft.kind === "http"
                  ? "Any answer under 400 passes. The container needs curl or wget."
                  : "It passes when the command exits with 0."}
              </p>
            </>
          )}
          <DialogFooter className="items-center">
            {heldBy || (problem && changed) ? (
              <p className="mr-auto text-xs text-muted-foreground">
                {heldBy ? `Set by ${heldBy}` : problem}
              </p>
            ) : null}
            <Button
              type="button"
              variant="ghost"
              onClick={() => onOpenChange(false)}
            >
              {editable ? "Cancel" : "Close"}
            </Button>
            {editable ? (
              <>
                <Button disabled={!canSave} type="submit" variant="outline">
                  {pending === "stay" ? (
                    <LoaderCircle className="animate-spin" />
                  ) : null}
                  Save
                </Button>
                <Button
                  disabled={
                    !canSave || !app.permissions.includes("instance.deploy")
                  }
                  type="button"
                  onClick={() => void submit("deploy")}
                >
                  {pending === "deploy" ? (
                    <LoaderCircle className="animate-spin" />
                  ) : (
                    <Rocket />
                  )}
                  Save and deploy
                </Button>
              </>
            ) : null}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function CheckField({
  children,
  hint,
  label,
}: {
  children: React.ReactNode
  hint?: string
  label: string
}) {
  return (
    <label className="block min-w-0">
      <span className="type-technical-label mb-2 block truncate text-muted-foreground">
        {label}
      </span>
      {children}
      {hint ? (
        <span className="type-meta mt-1 block text-muted-foreground">
          {hint}
        </span>
      ) : null}
    </label>
  )
}
