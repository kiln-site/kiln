import * as React from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"
import { LoaderCircle } from "lucide-react"

import { APP_SERVICE } from "@workspace/contracts/app-keys"
import {
  LOKI_PORT,
  logDrainWriteSchema,
  type LogDrainWrite,
} from "@workspace/contracts/log-drain"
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
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@workspace/ui/components/select"
import { showToast } from "@workspace/ui/components/sonner"
import { Switch } from "@workspace/ui/components/switch"
import { cn } from "@workspace/ui/lib/utils"

import { digits, Field } from "@/components/network/fields"
import { ConfirmDialog } from "@/components/network/network-page"
import { notALoginField } from "@/lib/not-a-login-field"
import { logDrainAppsQueryOptions, queryKeys } from "@/lib/query-options"
import {
  removeLogDrain,
  saveLogDrain,
  type LogDrainAppChoice,
  type LogDrainSent,
} from "@/server/log-drain"

type AuthKind = "none" | "basic" | "bearer"

const kinds = [
  ["app", "An App", "Observability or Loki, run by Kiln"],
  ["loki", "A Loki address", "Grafana Cloud, or one of your own"],
] as const

const authKinds = [
  ["none", "None"],
  ["basic", "Username and password"],
  ["bearer", "Bearer token"],
] as const

function draftOf(drain: LogDrainWrite | null, chosenAppId: string | null) {
  const destination = drain?.destination
  const app = destination?.kind === "app" ? destination : null
  const loki = destination?.kind === "loki" ? destination : null
  const auth = loki?.auth
  // An App's page may have chosen another than the one that's saved.
  const listener =
    !chosenAppId || chosenAppId === app?.appId ? app?.listener : null
  return {
    appId: chosenAppId ?? app?.appId ?? "",
    auth: (auth?.kind ?? "none") as AuthKind,
    kind: (loki && !chosenAppId ? "loki" : "app") as "app" | "loki",
    password: "",
    port: String(listener?.port ?? LOKI_PORT),
    service: listener?.service ?? "",
    systemLogs: drain?.systemLogs ?? true,
    tenantId: loki?.tenantId ?? "",
    token: "",
    url: loki?.url ?? "",
    username: auth?.kind === "basic" ? auth.username : "",
  }
}
type Draft = ReturnType<typeof draftOf>

const originOf = (url: string) =>
  URL.canParse(url) ? new URL(url).origin : null

/** Where the installation's logs go, and how Relays sign in there. */
export function LogDrainDialog({
  chosenAppId,
  drain,
  onClose,
}: {
  /** The App to start with, from its own page. */
  chosenAppId: string | null
  drain: LogDrainWrite | null
  onClose: () => void
}) {
  const { data: apps } = useQuery(logDrainAppsQueryOptions())
  const [draft, setDraft] = React.useState(() => draftOf(drain, chosenAppId))
  const update = (change: Partial<Draft>) =>
    setDraft((current) => ({ ...current, ...change }))
  // Until someone picks one, the App Kiln would.
  const appId =
    draft.appId || (apps?.find(({ listener }) => listener)?.id ?? "")
  const app = apps?.find(({ id }) => id === appId)

  const saved = drain?.destination.kind === "loki" ? drain.destination : null
  // Only for the address it was given for.
  const keepsSecret = (kind: AuthKind) =>
    saved?.auth.kind === kind && originOf(saved.url) === originOf(draft.url)
  const read = logDrainWriteSchema.safeParse({
    destination:
      draft.kind === "app"
        ? {
            appId,
            kind: "app",
            listener: app?.listener
              ? null
              : {
                  port: Number(draft.port),
                  service: draft.service.trim() || APP_SERVICE,
                },
          }
        : {
            auth:
              draft.auth === "basic"
                ? {
                    kind: "basic",
                    password: draft.password || null,
                    username: draft.username,
                  }
                : draft.auth === "bearer"
                  ? { kind: "bearer", token: draft.token || null }
                  : { kind: "none" },
            kind: "loki",
            tenantId: draft.tenantId.trim() || null,
            url: draft.url,
          },
    systemLogs: draft.systemLogs,
  } satisfies LogDrainWrite)
  const missingSecret =
    draft.kind === "loki" &&
    ((draft.auth === "basic" && !draft.password) ||
      (draft.auth === "bearer" && !draft.token)) &&
    !keepsSecret(draft.auth)
  const ready =
    read.success &&
    !missingSecret &&
    (draft.kind === "loki" || app !== undefined)

  const save = useChange(
    () => saveLogDrain({ data: read.data! }),
    drain ? "Log drain saved" : "Log drain set up",
    onClose
  )
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Log drain</DialogTitle>
          <DialogDescription>
            Every Relay sends its logs there itself, starting with what Docker
            still has from the past week.
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault()
            if (ready && !save.isPending) save.mutate()
          }}
        >
          <div
            aria-label="Where logs go"
            className="grid gap-2 sm:grid-cols-2"
            role="radiogroup"
          >
            {kinds.map(([kind, label, detail]) => (
              <button
                key={kind}
                aria-checked={draft.kind === kind}
                className={cn(
                  "flex flex-col gap-0.5 border px-3 py-2.5 text-left transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring",
                  draft.kind === kind
                    ? "border-primary/60 bg-primary/10"
                    : "hover:bg-muted/40"
                )}
                role="radio"
                type="button"
                onClick={() => update({ kind })}
              >
                <span className="text-[0.8125rem] font-medium">{label}</span>
                <span className="text-xs text-muted-foreground">{detail}</span>
              </button>
            ))}
          </div>
          {draft.kind === "app" ? (
            <AppFields
              app={app}
              appId={appId}
              apps={apps}
              draft={draft}
              onChange={update}
            />
          ) : (
            <LokiFields
              draft={draft}
              keepsSecret={keepsSecret(draft.auth)}
              onChange={update}
            />
          )}
          <label className="flex items-center justify-between gap-4 border px-3 py-2.5">
            <span>
              <span className="block text-[0.8125rem] font-medium">
                System logs
              </span>
              <span className="mt-0.5 block text-xs text-muted-foreground">
                Each Relay’s own machine too, from journald or /var/log.
              </span>
            </span>
            <Switch
              checked={draft.systemLogs}
              onCheckedChange={(systemLogs) => update({ systemLogs })}
            />
          </label>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button disabled={!ready || save.isPending} type="submit">
              {save.isPending ? (
                <LoaderCircle className="animate-spin" />
              ) : null}
              {drain ? "Save" : "Send logs"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function AppFields({
  app,
  appId,
  apps,
  draft,
  onChange,
}: {
  app: LogDrainAppChoice | undefined
  appId: string
  apps: ReadonlyArray<LogDrainAppChoice> | undefined
  draft: Draft
  onChange: (change: Partial<Draft>) => void
}) {
  const known = apps?.filter(({ listener }) => listener) ?? []
  const others = apps?.filter(({ listener }) => !listener) ?? []
  if (apps && known.length === 0 && others.length === 0) {
    return (
      <p className="text-xs leading-5 text-muted-foreground">
        There are no Apps yet. <InstallObservability />
      </p>
    )
  }
  return (
    <>
      <Field label="App">
        <Select
          disabled={!apps}
          value={appId}
          onValueChange={(value) => onChange({ appId: value })}
        >
          <SelectTrigger className="w-full">
            <SelectValue placeholder={apps ? "Choose an App" : "Loading…"} />
          </SelectTrigger>
          <SelectContent>
            <AppGroup apps={known} label="Takes logs" />
            <AppGroup apps={others} label="Other Apps" />
          </SelectContent>
        </Select>
      </Field>
      {apps && known.length === 0 ? (
        <p className="text-xs leading-5 text-muted-foreground">
          None of these is from a Brick Kiln knows takes logs.{" "}
          <InstallObservability />
        </p>
      ) : null}
      {app?.listener ? (
        <p className="text-xs leading-5 text-muted-foreground">
          {app.listener.protocol === "otlp"
            ? `Relays use its own token. ${app.relayName} reaches it privately, and other Relays at its web route to port ${app.listener.port}.`
            : `${app.relayName} reaches it privately. For other Relays, choose the Observability stack’s OpenTelemetry Collector instead, which takes a token.`}
        </p>
      ) : app ? (
        <>
          <div className={cn("grid gap-3", app.compose && "sm:grid-cols-2")}>
            {app.compose ? (
              <Field label="Service">
                <Input
                  {...notALoginField}
                  className="font-mono"
                  placeholder="loki"
                  spellCheck={false}
                  value={draft.service}
                  onChange={(event) =>
                    onChange({ service: event.target.value })
                  }
                />
              </Field>
            ) : null}
            <Field label="Port">
              <Input
                {...notALoginField}
                className="font-mono"
                inputMode="numeric"
                value={draft.port}
                onChange={(event) =>
                  onChange({ port: digits(event.target.value) })
                }
              />
            </Field>
          </div>
          <p className="text-xs leading-5 text-muted-foreground">
            It has to take Loki’s push API there, without credentials.
          </p>
        </>
      ) : null}
    </>
  )
}

function AppGroup({
  apps,
  label,
}: {
  apps: ReadonlyArray<LogDrainAppChoice>
  label: string
}) {
  if (apps.length === 0) return null
  return (
    <SelectGroup>
      <SelectLabel>{label}</SelectLabel>
      {apps.map((app) => (
        <SelectItem key={app.id} value={app.id}>
          {app.name}
          <span className="ml-2 text-muted-foreground">{app.relayName}</span>
        </SelectItem>
      ))}
    </SelectGroup>
  )
}

function InstallObservability() {
  return (
    <>
      Install the Observability Brick from{" "}
      <Link className="font-medium text-foreground underline" to="/infra/apps">
        Apps
      </Link>{" "}
      for Loki, Grafana and a collector ready to use.
    </>
  )
}

function LokiFields({
  draft,
  keepsSecret,
  onChange,
}: {
  draft: Draft
  keepsSecret: boolean
  onChange: (change: Partial<Draft>) => void
}) {
  const secretPlaceholder = keepsSecret ? "Saved. Type to replace it" : ""
  return (
    <>
      <Field label="Address">
        <Input
          {...notALoginField}
          className="font-mono"
          placeholder="https://loki.example.com"
          spellCheck={false}
          type="url"
          value={draft.url}
          onChange={(event) => onChange({ url: event.target.value })}
        />
      </Field>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Credentials">
          <Select
            value={draft.auth}
            onValueChange={(auth) => onChange({ auth: auth as AuthKind })}
          >
            <SelectTrigger className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {authKinds.map(([kind, label]) => (
                <SelectItem key={kind} value={kind}>
                  {label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <Field label="Tenant ID">
          <Input
            {...notALoginField}
            className="font-mono"
            placeholder="None"
            spellCheck={false}
            value={draft.tenantId}
            onChange={(event) => onChange({ tenantId: event.target.value })}
          />
        </Field>
        {draft.auth === "basic" ? (
          <>
            <Field label="Username">
              <Input
                {...notALoginField}
                className="font-mono"
                spellCheck={false}
                value={draft.username}
                onChange={(event) => onChange({ username: event.target.value })}
              />
            </Field>
            <Field label="Password">
              <Input
                {...notALoginField}
                className="font-mono"
                placeholder={secretPlaceholder}
                type="password"
                value={draft.password}
                onChange={(event) => onChange({ password: event.target.value })}
              />
            </Field>
          </>
        ) : draft.auth === "bearer" ? (
          <Field className="sm:col-span-2" label="Token">
            <Input
              {...notALoginField}
              className="font-mono"
              placeholder={secretPlaceholder}
              type="password"
              value={draft.token}
              onChange={(event) => onChange({ token: event.target.value })}
            />
          </Field>
        ) : null}
      </div>
      <p className="text-xs leading-5 text-muted-foreground">
        {draft.auth !== "none" && draft.url.startsWith("http://")
          ? "Credentials and logs go to an http address unencrypted."
          : "It has to be reachable from every Relay."}
      </p>
    </>
  )
}

export function RemoveLogDrainDialog({ onClose }: { onClose: () => void }) {
  const remove = useChange(
    () => removeLogDrain(),
    "Log drain turned off",
    onClose
  )
  return (
    <ConfirmDialog
      action="Turn off"
      error={null}
      pending={remove.isPending}
      title="Turn off the log drain?"
      onConfirm={() => remove.mutate()}
      onOpenChange={(open) => !open && onClose()}
    >
      Relays stop sending logs, and Kiln forgets the credentials. What was
      already sent stays where it is.
    </ConfirmDialog>
  )
}

function useChange(
  change: () => Promise<LogDrainSent>,
  done: string,
  onClose: () => void
) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: change,
    onError: (error) => {
      showToast({ message: error.message, type: "error" })
    },
    onSuccess: async ({ refused }) => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.logDrain.all })
      showToast(
        refused.length > 0
          ? {
              message: `${done}, but not taken by ${refused.join("; ")}`,
              type: "info",
            }
          : { message: done, type: "success" }
      )
      onClose()
    },
  })
}
