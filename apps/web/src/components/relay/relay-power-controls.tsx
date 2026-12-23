import * as React from "react"
import { useMutation, useQuery } from "@tanstack/react-query"
import { useRouteContext } from "@tanstack/react-router"
import {
  EllipsisVertical,
  LoaderCircle,
  Pause,
  Play,
  Power,
  RotateCw,
} from "lucide-react"

import type { RelayWorkWait } from "@workspace/contracts/relay-instance"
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
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@workspace/ui/components/popover"
import { Input } from "@workspace/ui/components/input"
import { showToast } from "@workspace/ui/components/sonner"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip"

import {
  RelayPauseDialog,
  useRelayPauseToggle,
} from "@/components/relay/relay-actions"
import { AccountUsernameField } from "@/components/account-username-field"
import { useRelayLiveStatus } from "@/components/relay/relay-presentation"
import {
  cutOffWarning,
  describeWork,
  RelayWorkNotice,
  relaysAreBusy,
  useRelaysWork,
} from "@/components/relay/relay-work-notice"
import { PowerActionButton } from "@/components/workspace-power-controls"
import { relayHostAccessQueryOptions } from "@/lib/relay-host-access"
import { messageFrom } from "@/lib/error-message"
import { isDevelopmentBypassIdentity } from "@/lib/development-bypass"
import type { RelayDirectoryEntry } from "@/lib/relay-route"
import { restartRelay, restartRelayHost } from "@/server/relay-host"
import { endRelayWait, type RelaysWork } from "@/server/relay-work"

type RelayRestartTarget = "relay" | "host"

const restartCopy = {
  host: {
    action: "Restart host",
    description:
      "All game servers, apps, and databases on this host will restart.",
    title: (name: string) => `Restart ${name}’s host?`,
  },
  relay: {
    action: "Restart Relay",
    description:
      "Game servers keep running. The Relay reconnects in a few seconds.",
    title: (name: string) => `Restart ${name}?`,
  },
} satisfies Record<RelayRestartTarget, unknown>

// The Relay workspace's header actions: Restart Relay, and a menu that also
// pauses or resumes the Relay and restarts its host.
export const RelayPowerControls = React.memo(function RelayPowerControls({
  permissions,
  relay,
}: {
  permissions: { pause: boolean; restartHost: boolean; restartRelay: boolean }
  relay: RelayDirectoryEntry
}) {
  const [menuOpen, setMenuOpen] = React.useState(false)
  const [confirming, setConfirming] = React.useState<
    RelayRestartTarget | "pause" | null
  >(null)
  const pause = useRelayPauseToggle(relay)
  const { connected, updating } = useRelayLiveStatus(relay)
  // Asked when the menu opens: with host access off, the Relay refuses.
  const { data: hostAccess } = useQuery({
    ...relayHostAccessQueryOptions(relay.id),
    enabled: menuOpen && permissions.restartHost && connected,
    select: (access) => access.terminal,
  })
  if (
    !permissions.pause &&
    !permissions.restartRelay &&
    !permissions.restartHost
  )
    return null

  // Restarting mid-update could break the update.
  const restartUnavailable = !relay.enabled || !connected || updating

  // Pausing asks first; resuming doesn't.
  function togglePause() {
    setMenuOpen(false)
    if (relay.enabled) setConfirming("pause")
    else void pause.toggle()
  }

  function confirmRestart(target: RelayRestartTarget) {
    setMenuOpen(false)
    setConfirming(target)
  }

  return (
    <div className="flex shrink-0 items-center justify-end gap-1.5">
      {permissions.restartRelay ? (
        <Button
          variant="outline"
          size="sm"
          className="hidden h-9 min-w-[6.5rem] justify-center gap-1.5 !border-red-500/65 !bg-red-600 px-3 text-xs !text-white shadow-none hover:!border-red-400 hover:!bg-red-500 disabled:!border-red-500/35 disabled:!bg-red-600/45 disabled:!text-white/70 md:inline-flex"
          disabled={restartUnavailable}
          onClick={() => setConfirming("relay")}
        >
          <RotateCw />
          Restart Relay
        </Button>
      ) : null}
      <Popover open={menuOpen} onOpenChange={setMenuOpen}>
        <Tooltip>
          <TooltipTrigger asChild>
            <PopoverTrigger asChild>
              <Button
                variant="outline"
                size="icon-lg"
                className="h-9 w-8 bg-card shadow-none"
                aria-label="Relay actions"
              >
                <EllipsisVertical />
              </Button>
            </PopoverTrigger>
          </TooltipTrigger>
          <TooltipContent side="bottom" sideOffset={6}>
            Relay actions
          </TooltipContent>
        </Tooltip>
        <PopoverContent
          align="end"
          sideOffset={7}
          className="w-[min(17rem,calc(100vw-1.5rem))] p-0"
        >
          <div className="p-1">
            <p className="type-technical-label border-b px-2 py-2 text-muted-foreground">
              Relay actions
            </p>
            {permissions.pause ? (
              <PowerActionButton
                description={
                  relay.enabled
                    ? "Stop requesting data from this Relay"
                    : "Reconnect Hearth to this Relay"
                }
                disabled={pause.pending}
                icon={
                  relay.enabled ? (
                    <Pause className="size-3.5" />
                  ) : (
                    <Play className="size-3.5" />
                  )
                }
                label={relay.enabled ? "Pause" : "Resume"}
                tone={relay.enabled ? "default" : "start"}
                onClick={togglePause}
              />
            ) : null}
            {permissions.restartRelay ? (
              <PowerActionButton
                description="Game servers keep running"
                disabled={restartUnavailable}
                icon={<RotateCw className="size-3.5" />}
                label="Restart Relay"
                onClick={() => confirmRestart("relay")}
              />
            ) : null}
            {permissions.restartHost ? (
              <PowerActionButton
                description={
                  hostAccess === false
                    ? "Host access is off on this Relay"
                    : "Reboots everything on this machine"
                }
                disabled={restartUnavailable || hostAccess === false}
                icon={<Power className="size-3.5" />}
                label="Restart host"
                tone="kill"
                onClick={() => confirmRestart("host")}
              />
            ) : null}
          </div>
        </PopoverContent>
      </Popover>
      {confirming === "pause" ? (
        <RelayPauseDialog relay={relay} onClose={() => setConfirming(null)} />
      ) : confirming ? (
        <RelayRestartDialog
          permissions={permissions}
          relay={relay}
          target={confirming}
          onClose={() => setConfirming(null)}
        />
      ) : null}
    </div>
  )
})

// Mounted only while open, so each opening starts with an empty password.
function RelayRestartDialog({
  permissions,
  relay,
  target,
  onClose,
}: {
  permissions: RelayRestartPermissions
  relay: RelayDirectoryEntry
  target: RelayRestartTarget
  onClose: () => void
}) {
  const copy = restartCopy[target]
  const passwordRequired = useAccountPasswordRequired() && target === "host"
  const [password, setPassword] = React.useState("")
  const relayIds = [relay.id]
  const work = useRelaysWork(relayIds)
  const busyWork = work && relaysAreBusy(work) ? work : null
  const restart = useMutation({
    mutationFn: (now: boolean) =>
      target === "relay"
        ? restartRelay({ data: { now, relayId: relay.id } })
        : restartRelayHost({ data: { now, password, relayId: relay.id } }),
    onSuccess: ({ waits }) => {
      onClose()
      const name = target === "relay" ? relay.name : `${relay.name}’s host`
      showToast({
        type: "info",
        message: waits
          ? `Restarting ${name} once its work finishes`
          : `Restarting ${name}`,
        duration: 4_000,
      })
    },
  })
  const pending = restart.isPending
  const error = restart.error
    ? messageFrom(
        restart.error,
        target === "relay"
          ? "Could not restart the Relay."
          : "Could not restart the host."
      )
    : null

  function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending || (passwordRequired && !password)) return
    restart.mutate(false)
  }

  if (work?.wait) {
    return (
      <RelayWaitDialog
        allowed={
          work.wait.before === "hostRestart"
            ? permissions.restartHost
            : permissions.restartRelay
        }
        relay={relay}
        wait={work.wait}
        work={work}
        onClose={onClose}
      />
    )
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !pending) onClose()
      }}
    >
      <DialogContent className="sm:max-w-md" showCloseButton={!pending}>
        <DialogHeader>
          <DialogTitle>{copy.title(relay.name)}</DialogTitle>
          <DialogDescription>{copy.description}</DialogDescription>
        </DialogHeader>
        <form className="grid gap-4" onSubmit={submit}>
          {passwordRequired ? (
            <HostRestartPassword
              disabled={pending}
              value={password}
              onChange={(value) => {
                setPassword(value)
                restart.reset()
              }}
            />
          ) : null}
          <RelayWorkNotice action="restart" relayIds={relayIds} work={work} />
          {error ? (
            <p role="alert" className="type-meta text-destructive">
              {error}
            </p>
          ) : null}
          <DialogFooter>
            <Button
              disabled={pending}
              type="button"
              variant="ghost"
              onClick={onClose}
            >
              Cancel
            </Button>
            {busyWork ? (
              <Button
                disabled={pending || (passwordRequired && !password)}
                type="button"
                variant={target === "host" ? "destructive" : "outline"}
                onClick={() => restart.mutate(true)}
              >
                Restart now
              </Button>
            ) : null}
            <Button
              disabled={pending || (passwordRequired && !password)}
              type="submit"
              // Cutting the work off is the harsher choice, so it's the red
              // one.
              variant={
                target === "host" && !busyWork ? "destructive" : "default"
              }
            >
              {pending ? (
                <LoaderCircle className="animate-spin" />
              ) : target === "relay" ? (
                <RotateCw />
              ) : (
                <Power />
              )}
              {busyWork ? "Wait and restart" : copy.action}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

type RelayRestartPermissions = {
  restartHost: boolean
  restartRelay: boolean
}

// The development user has no password to ask for.
const useAccountPasswordRequired = () =>
  useRouteContext({
    from: "/_app",
    select: ({ user }) => !isDevelopmentBypassIdentity(user),
  })

function HostRestartPassword({
  disabled,
  value,
  onChange,
}: {
  disabled: boolean
  value: string
  onChange: (value: string) => void
}) {
  const email = useRouteContext({
    from: "/_app",
    select: ({ user }) => user.email,
  })
  return (
    <div className="grid gap-1.5">
      <AccountUsernameField email={email} />
      <label
        htmlFor="restart-host-password"
        className="type-technical-label text-muted-foreground"
      >
        Account password
      </label>
      <Input
        id="restart-host-password"
        aria-label="Account password"
        type="password"
        value={value}
        onChange={(event) => onChange(event.currentTarget.value)}
        autoComplete="current-password"
        autoFocus
        placeholder="Enter your account password"
        className="bg-background"
        disabled={disabled}
        required
      />
    </div>
  )
}

const waitCopy = {
  hostRestart: { now: "Restart now", what: "Its host restarts" },
  restart: { now: "Restart now", what: "It restarts" },
  update: { now: "Update now", what: "It updates" },
} satisfies Record<RelayWorkWait["before"], unknown>

// Shown instead of asking to restart when a restart or an update already
// waits for what the Relay is doing. Going ahead takes what asking for that
// restart or update does.
function RelayWaitDialog({
  allowed,
  relay,
  wait,
  work,
  onClose,
}: {
  allowed: boolean
  relay: RelayDirectoryEntry
  wait: RelayWorkWait
  work: RelaysWork
  onClose: () => void
}) {
  const copy = waitCopy[wait.before]
  const host = wait.before === "hostRestart"
  const passwordRequired = useAccountPasswordRequired() && host && allowed
  const [password, setPassword] = React.useState("")
  const end = useMutation({
    mutationFn: () =>
      endRelayWait({
        data: {
          before: wait.before,
          ...(host && { password }),
          relayId: relay.id,
        },
      }),
    onSuccess: onClose,
  })
  const unready = end.isPending || (passwordRequired && !password)
  // Nothing in the moment between the last one finishing and the restart.
  const running = describeWork(work)
  const warning = allowed ? cutOffWarning(work) : null
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            {relay.name} is waiting for {running} to finish
          </DialogTitle>
          <DialogDescription>
            {copy.what} after that, by{" "}
            {new Date(wait.until).toLocaleTimeString([], {
              hour: "numeric",
              minute: "2-digit",
            })}{" "}
            at the latest.
            {allowed ? ` Going ahead now cuts off ${running}.` : null}
            {warning ? (
              <>
                {" "}
                <span className="font-medium text-foreground">{warning}</span>
              </>
            ) : null}
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault()
            if (allowed && !unready) end.mutate()
          }}
        >
          {passwordRequired ? (
            <HostRestartPassword
              disabled={end.isPending}
              value={password}
              onChange={(value) => {
                setPassword(value)
                end.reset()
              }}
            />
          ) : null}
          {end.error ? (
            <p role="alert" className="type-meta text-destructive">
              {messageFrom(end.error, "Could not go ahead now.")}
            </p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              {allowed ? "Keep waiting" : "Close"}
            </Button>
            {allowed ? (
              <Button
                disabled={unready}
                type="submit"
                variant={host ? "destructive" : "default"}
              >
                {end.isPending ? (
                  <LoaderCircle className="animate-spin" />
                ) : null}
                {copy.now}
              </Button>
            ) : null}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
