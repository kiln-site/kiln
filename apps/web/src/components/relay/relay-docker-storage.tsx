import * as React from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { HardDrive, Images, Layers } from "lucide-react"
import {
  relayDockerPolicySchema,
  type RelayDockerPolicy,
  type RelayDockerStorage,
} from "@workspace/contracts"

import { Input } from "@workspace/ui/components/input"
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

import { InfoFact, InfoHint, InfoSection } from "@/components/info-page"
import { messageFrom } from "@/components/relay/relay-actions"
import { useRelayLiveStatus } from "@/components/relay/relay-presentation"
import { useRelayPermission } from "@/components/relay/relay-settings"
import { RelativeTime } from "@/components/relative-time"
import { formatBytes } from "@/lib/format-bytes"
import {
  appDirectoryQueryOptions,
  queryKeys,
  relayDockerStorageQueryOptions,
} from "@/lib/query-options"
import type { RelayDirectoryEntry } from "@/lib/relay-route"
import {
  cleanUpRelayDocker,
  getRelayDockerPolicy,
  saveRelayDockerPolicy,
} from "@/server/relay-docker"

function PrivateNetworks({
  pool,
}: {
  pool: RelayDockerStorage["networkPool"]
}) {
  if (typeof pool === "string") {
    const description = {
      custom: "Docker managed · Custom pools",
      docker: "Docker managed",
      unavailable: "Docker managed · Host routes unavailable",
      full: "Docker managed · Default range full",
      unknown: "Capacity unavailable",
    }[pool]
    return <InfoFact label="Private networks">{description}</InfoFact>
  }
  const low = pool.available <= pool.total / 10
  return (
    <InfoFact label="Private networks">
      <span className={low ? "text-amber-200 light:text-amber-800" : undefined}>
        {pool.available.toLocaleString()} of {pool.total.toLocaleString()}{" "}
        available in {pool.range}
        {low ? " · Low capacity" : null}
      </span>
      <InfoHint label="About private networks" title="Private networks">
        <p>
          Each network uses a /24. Docker networks and host routes reduce the
          available count. Change KILN_RELAY_NETWORK_POOL in Kiln → Info →
          Settings.
        </p>
      </InfoHint>
    </InfoFact>
  )
}

// What Docker holds on the Relay's host, what Kiln's cleanup could remove
// of it, and a cleanup now for someone who may configure the Relay.
export function RelayDockerStorageSection({
  relay,
}: {
  relay: RelayDirectoryEntry
}) {
  const { connected } = useRelayLiveStatus(relay)
  const canClean = useRelayPermission(relay.id, "relay.configure")
  const [settings, setSettings] = React.useState(false)
  const [choosing, setChoosing] = React.useState(false)
  const { data: storage, error } = useQuery({
    ...relayDockerStorageQueryOptions(relay.id),
    enabled: connected,
  })
  useCleanupFinishedToast(relay, storage)
  const running = storage?.cleaning ?? null
  const action =
    canClean && connected ? (
      <div className="flex gap-2">
        <Button size="sm" variant="ghost" onClick={() => setSettings(true)}>
          Settings
        </Button>
        {settings ? (
          <PolicyDialog relay={relay} close={() => setSettings(false)} />
        ) : null}
        <Button
          disabled={!storage || running !== null}
          size="sm"
          variant="outline"
          onClick={() => setChoosing(true)}
        >
          {running ? "Cleaning up…" : "Clean up"}
        </Button>
      </div>
    ) : null

  if (!storage || !connected) {
    return (
      <InfoSection icon={<HardDrive />} title="Docker storage" action={action}>
        <p className="py-3 text-[0.8125rem] text-muted-foreground">
          {!relay.enabled
            ? "Resume this Relay to see its Docker storage."
            : !connected
              ? "Docker storage appears once Hearth reaches the Relay."
              : error
                ? messageFrom(error, "Could not read Docker storage.")
                : "Measuring Docker storage…"}
        </p>
      </InfoSection>
    )
  }

  return (
    <InfoSection icon={<HardDrive />} title="Docker storage" action={action}>
      <InfoFact label="Images">
        {storage.images.count} · {formatBytes(storage.images.bytes)}
      </InfoFact>
      <InfoFact label="Kiln can remove">
        {amount(storage.reclaimable)}
        <InfoHint label="What Kiln removes" title="What Kiln removes">
          <p>
            Each App keeps its configured number of successful deployments (two
            by default) and its latest failed build for a day. The Relay
            protects every container’s image and the previous Hearth and Relay
            versions. Cleaning up now skips the usual one-day wait for other
            unused images.
          </p>
        </InfoHint>
      </InfoFact>
      <InfoFact label="Other unused images">
        {amount(storage.unknown)}
        <InfoHint
          label="About images Kiln didn’t run"
          title="Images Kiln didn’t run"
        >
          <p>
            Images no Kiln container has used since the Relay began keeping
            track, such as ones pulled by hand or left from before. Kiln removes
            them only when you ask.
          </p>
        </InfoHint>
      </InfoFact>
      <PrivateNetworks pool={storage.networkPool} />
      <InfoFact label="Build cache">
        {formatBytes(storage.buildCache.bytes)}
        {storage.buildCache.reclaimableBytes > 0
          ? ` · ${formatBytes(storage.buildCache.reclaimableBytes)} unused and unshared`
          : null}
      </InfoFact>
      {storage.leftoverContainers > 0 ? (
        <InfoFact label="Leftover containers">
          {storage.leftoverContainers} waiting to be removed
        </InfoFact>
      ) : null}
      <InfoFact label={running ? "Cleanup" : "Last cleanup"}>
        {running ? (
          <span className="truncate">
            Running, started <RelativeTime timestamp={running.startedAt} />
          </span>
        ) : (
          <LastCleanup cleanup={storage.lastCleanup} />
        )}
      </InfoFact>
      {choosing ? (
        <CleanUpDialog
          relay={relay}
          storage={storage}
          onOpenChange={setChoosing}
        />
      ) : null}
    </InfoSection>
  )
}

// Says how a cleanup this page saw running ended, once it's done. One that
// ends after someone leaves the page shows as the card's last cleanup.
function useCleanupFinishedToast(
  relay: RelayDirectoryEntry,
  storage: RelayDockerStorage | undefined
) {
  const watching = React.useRef<number | null>(null)
  const startedAt = storage?.cleaning?.startedAt ?? null
  const finished = storage?.lastCleanup ?? null
  React.useEffect(() => {
    if (startedAt !== null) {
      watching.current = startedAt
      return
    }
    const since = watching.current
    if (since === null || !finished || finished.finishedAt < since) return
    watching.current = null
    showToast(
      finished.error
        ? {
            description: finished.error,
            message: `${relay.name} didn’t finish cleaning up`,
            type: "error",
          }
        : {
            description: capitalized(`${cleanupSummary(finished)}.`),
            message: `Cleaned up ${relay.name}`,
            type: "success",
          }
    )
  }, [finished, relay.name, startedAt])
}

function capitalized(text: string) {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`
}

function amount({ bytes, images }: { bytes: number; images: number }) {
  return images === 0
    ? "Nothing"
    : `${images} ${images === 1 ? "image" : "images"} · ${formatBytes(bytes)}`
}

function LastCleanup({
  cleanup,
}: {
  cleanup: RelayDockerStorage["lastCleanup"]
}) {
  if (!cleanup) return <>Not since the Relay started</>
  if (cleanup.error) {
    return (
      <span className="truncate" title={cleanup.error}>
        <RelativeTime timestamp={cleanup.finishedAt} /> · didn’t finish
      </span>
    )
  }
  return (
    <span className="truncate">
      <RelativeTime timestamp={cleanup.finishedAt} /> ·{" "}
      {cleanupSummary(cleanup)}
    </span>
  )
}

// Image sizes include layers Docker may keep. Only the daemon's cache
// result measures reclaimed space.
function cleanupSummary({
  buildCacheBytes,
  containers,
  images,
}: NonNullable<RelayDockerStorage["lastCleanup"]>) {
  const parts = [
    ...(images > 0 ? [`${images} ${images === 1 ? "image" : "images"}`] : []),
    ...(buildCacheBytes > 0
      ? [`${formatBytes(buildCacheBytes)} of cache freed`]
      : []),
    ...(containers > 0
      ? [`${containers} ${containers === 1 ? "container" : "containers"}`]
      : []),
  ]
  return parts.length > 0 ? parts.join(", ") : "nothing to remove"
}

function CleanUpDialog({
  onOpenChange,
  relay,
  storage,
}: {
  onOpenChange: (open: boolean) => void
  relay: RelayDirectoryEntry
  storage: RelayDockerStorage
}) {
  const queryClient = useQueryClient()
  const [buildCache, setBuildCache] = React.useState(false)
  const [unknownImages, setUnknownImages] = React.useState(false)
  // Only starting it waits: the cleanup itself runs on the Relay in the
  // background, and the card shows it until it's done.
  const cleanup = useMutation({
    mutationFn: () =>
      cleanUpRelayDocker({
        data: { buildCache, relayId: relay.id, unknownImages },
      }),
    onSuccess: async (started) => {
      onOpenChange(false)
      // A read from before it started mustn't land after and hide it.
      await queryClient.cancelQueries({
        queryKey: queryKeys.relayDockerStorage(relay.id),
      })
      queryClient.setQueryData<RelayDockerStorage>(
        queryKeys.relayDockerStorage(relay.id),
        (current) =>
          current && {
            ...current,
            cleaning: { startedAt: started.startedAt },
          }
      )
      showToast({
        description: started.alreadyRunning
          ? "The current cleanup will continue."
          : "It runs in the background; you can leave this page.",
        message: started.alreadyRunning
          ? `${relay.name} is already cleaning up`
          : `Cleaning up ${relay.name}`,
        type: "info",
      })
    },
    onError: (cause) =>
      showToast({
        description: messageFrom(cause, "The Relay didn’t start cleaning up."),
        message: "Could not clean up Docker",
        type: "error",
      }),
  })
  const pending = cleanup.isPending

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!pending) onOpenChange(open)
      }}
    >
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Clean up {relay.name}’s Docker?</DialogTitle>
          <DialogDescription>
            {storage.reclaimable.images > 0
              ? `Removes ${amount(storage.reclaimable)} Kiln no longer needs, and any leftover containers.`
              : "Kiln has no images of its own to remove right now; any leftover containers are removed."}{" "}
            Volumes and their data are never removed.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-2">
          <CleanUpOption
            checked={unknownImages}
            disabled={pending}
            icon={<Images />}
            title={`Also remove other unused images (${formatBytes(storage.unknown.bytes)})`}
            onChange={setUnknownImages}
          >
            Images no container uses that Kiln didn’t run, including ones pulled
            by hand on this host. They’re downloaded again if needed.
          </CleanUpOption>
          <CleanUpOption
            checked={buildCache}
            disabled={pending}
            icon={<Layers />}
            title={`Also clear unused build cache (about ${formatBytes(storage.buildCache.reclaimableBytes)} unshared)`}
            onChange={setBuildCache}
          >
            Docker’s build cache is shared with every build on this host, so the
            next App build, and yours, start from scratch.
          </CleanUpOption>
        </div>
        <DialogFooter>
          <Button
            disabled={pending}
            type="button"
            variant="ghost"
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button
            disabled={pending}
            type="button"
            onClick={() => cleanup.mutate()}
          >
            {pending ? "Starting…" : "Clean up"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function CleanUpOption({
  checked,
  children,
  disabled,
  icon,
  onChange,
  title,
}: {
  checked: boolean
  children: React.ReactNode
  disabled: boolean
  icon: React.ReactNode
  onChange: (checked: boolean) => void
  title: string
}) {
  const id = React.useId()
  return (
    <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-border/70 bg-background/35 p-3 transition-colors hover:bg-muted/25 has-checked:border-primary/35 has-checked:bg-primary/[0.06]">
      <input
        aria-describedby={id}
        checked={checked}
        className="mt-0.5 size-4 shrink-0 rounded-[3px] border-input accent-primary"
        disabled={disabled}
        type="checkbox"
        onChange={(event) => onChange(event.target.checked)}
      />
      <span className="mt-0.5 shrink-0 text-muted-foreground [&>svg]:size-4">
        {icon}
      </span>
      <span className="min-w-0">
        <span className="block text-sm font-semibold">{title}</span>
        <span
          id={id}
          className="mt-0.5 block text-xs leading-5 text-muted-foreground"
        >
          {children}
        </span>
      </span>
    </label>
  )
}

function PolicyDialog({
  relay,
  close,
}: {
  relay: RelayDirectoryEntry
  close: () => void
}) {
  const client = useQueryClient()
  const key = queryKeys.relayDockerPolicy(relay.id)
  const settings = useQuery({
    queryKey: key,
    queryFn: () => getRelayDockerPolicy({ data: { relayId: relay.id } }),
    gcTime: 0,
    refetchOnWindowFocus: false,
  })
  const apps = useQuery(appDirectoryQueryOptions())
  const save = useMutation({
    mutationFn: ({
      policy,
      previous,
    }: {
      policy: RelayDockerPolicy
      previous: RelayDockerPolicy
    }) =>
      saveRelayDockerPolicy({ data: { relayId: relay.id, policy, previous } }),
    onSuccess: (saved) => {
      client.setQueryData(key, saved)
      void client.invalidateQueries({
        queryKey: queryKeys.relayDockerStorage(relay.id),
      })
      close()
      showToast({ message: "Saved Docker cleanup settings", type: "success" })
    },
    onError: async (cause, { previous }) => {
      // Keep the draft on transient errors. A stale form must reopen with
      // the newer settings before the user can try saving again.
      const current = await settings.refetch()
      if (
        current.data &&
        JSON.stringify(current.data) !== JSON.stringify(previous)
      )
        close()
      showToast({
        message: "Could not save Docker cleanup settings",
        description: messageFrom(cause, "Reopen settings and try again."),
        type: "error",
      })
    },
  })
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !save.isPending) close()
      }}
    >
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Docker cleanup</DialogTitle>
          <DialogDescription>
            Applies to future cleanups on {relay.name}. Volumes and images used
            by containers stay protected.
          </DialogDescription>
        </DialogHeader>
        {settings.data ? (
          <PolicyForm
            initial={settings.data}
            apps={apps.data?.filter((app) => app.relayId === relay.id)}
            appsError={apps.isError}
            close={close}
            pending={save.isPending}
            save={save.mutate}
          />
        ) : (
          <p className="text-sm text-muted-foreground">
            {settings.error
              ? messageFrom(settings.error, "Could not load settings.")
              : "Loading settings…"}
          </p>
        )}
      </DialogContent>
    </Dialog>
  )
}

const thresholds = [
  ["targetPercent", "Target", 1, 98],
  ["startPercent", "Start", 2, 99],
  ["criticalPercent", "Critical", 3, 100],
] as const

function PolicyForm({
  initial,
  apps,
  appsError,
  close,
  pending,
  save,
}: {
  initial: RelayDockerPolicy
  apps: ReadonlyArray<{ id: string; name: string }> | undefined
  appsError: boolean
  close: () => void
  pending: boolean
  save: (data: {
    previous: RelayDockerPolicy
    policy: RelayDockerPolicy
  }) => void
}) {
  // Keep the original values for conflict detection even if a refetch lands.
  const [previous] = React.useState(initial)
  const [error, setError] = React.useState<string | null>(null)
  const submit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    const appRetention = { ...previous.appRetention }
    for (const app of apps ?? []) {
      const count = Number(data.get(app.id))
      if (count === 2) delete appRetention[app.id]
      else appRetention[app.id] = count
    }
    const result = relayDockerPolicySchema.safeParse({
      appRetention,
      cacheHours: Number(data.get("cacheHours")),
      pruneCache: data.has("pruneCache"),
      startPercent: Number(data.get("startPercent")),
      targetPercent: Number(data.get("targetPercent")),
      criticalPercent: Number(data.get("criticalPercent")),
    })
    if (!result.success) {
      const issue = result.error.issues[0]
      const [field, id] = issue?.path ?? []
      const label =
        field === "appRetention"
          ? (apps?.find((app) => app.id === id)?.name ?? "App image retention")
          : field === "cacheHours"
            ? "Minimum time unused"
            : thresholds.find(([key]) => key === field)?.[1]
      const message = issue?.message ?? "Check the cleanup settings."
      setError(label ? `${label} — ${message}` : message)
      return
    }
    setError(null)
    save({ previous, policy: result.data })
  }
  return (
    <form className="space-y-5 text-sm" onSubmit={submit}>
      <fieldset className="space-y-2" disabled={pending}>
        <legend className="font-medium">Disk usage</legend>
        <div className="grid grid-cols-3 gap-3">
          {thresholds.map(([key, label, min, max]) => (
            <label key={key} className="space-y-1 text-xs">
              {label} (%)
              <Input
                type="number"
                name={key}
                required
                min={min}
                max={max}
                defaultValue={previous[key]}
              />
            </label>
          ))}
        </div>
        <p className="text-xs leading-5 text-muted-foreground">
          The Relay checks disk usage before builds and on schedule. At the
          start threshold, it removes eligible images until it reaches the
          target or runs out of candidates. At the critical threshold, other
          unused images Kiln ran can go without the one-day wait.
        </p>
      </fieldset>
      <fieldset disabled={pending} className="space-y-2">
        <legend className="font-medium">Build cache</legend>
        <label className="flex items-center gap-2">
          <input
            className="size-4 accent-primary"
            type="checkbox"
            name="pruneCache"
            defaultChecked={previous.pruneCache}
          />
          Trim unused cache if disk usage stays above target
        </label>
        <label className="flex items-center justify-between gap-3 text-xs">
          Minimum time unused (hours)
          <Input
            type="number"
            name="cacheHours"
            required
            min={1}
            max={8760}
            className="w-24"
            defaultValue={previous.cacheHours}
          />
        </label>
        <p className="text-xs leading-5 text-muted-foreground">
          This can slow down every build on the host, including builds outside
          Kiln. Requires Docker Engine API 1.48 or later.
        </p>
      </fieldset>
      <fieldset disabled={pending} className="space-y-2">
        <legend className="font-medium">App image retention</legend>
        <p className="text-xs leading-5 text-muted-foreground">
          Keep 1–20 successful deployments per App. The latest failed build
          stays for one day separately.
        </p>
        {apps?.length ? (
          <div className="max-h-40 space-y-2 overflow-y-auto">
            {apps.map((app) => (
              <label
                className="flex items-center justify-between gap-3"
                key={app.id}
              >
                <span className="truncate">{app.name}</span>
                <Input
                  className="w-24 shrink-0"
                  name={app.id}
                  type="number"
                  min={1}
                  max={20}
                  required
                  defaultValue={previous.appRetention[app.id] ?? 2}
                />
              </label>
            ))}
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">
            {appsError
              ? "Could not load Apps. Existing limits will be preserved."
              : apps
                ? "No Apps on this Relay. New Apps keep two deployments."
                : "Loading Apps…"}
          </p>
        )}
      </fieldset>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <DialogFooter>
        <Button
          type="button"
          variant="ghost"
          disabled={pending}
          onClick={close}
        >
          Cancel
        </Button>
        <Button type="submit" disabled={pending}>
          {pending ? "Saving…" : "Save settings"}
        </Button>
      </DialogFooter>
    </form>
  )
}
