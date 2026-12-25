import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"

import { Button } from "@workspace/ui/components/button"
import { showToast } from "@workspace/ui/components/sonner"

import { RelayKindIcon } from "@/components/instance-kind-icon"
import { StatusIndicator } from "@/components/status-indicator"
import { settlePromises } from "@/effect/promise"
import { messageFrom } from "@/lib/error-message"
import { kilnWatchQueryOptions } from "@/lib/query-options"
import {
  testKilnWatch,
  type KilnWatcher,
  type KilnWatchState,
} from "@/server/kiln-watch"

// The Relays that push to administrators' devices once Kiln stops working, on
// Kiln's Settings page. See docs/kiln-watch.md.

/** What finds it in the page's search, beside its name. */
export const kilnWatchSearchText =
  "relays watch kiln hearth down outages unreachable alerts push notifications monitor"

export const KilnWatchSection = React.memo(function KilnWatchSection() {
  // Asks the Relays now and then while it's shown.
  const { data } = useQuery(kilnWatchQueryOptions())
  const [testing, setTesting] = React.useState(false)
  const test = async () => {
    setTesting(true)
    const [settled] = await settlePromises([testKilnWatch], (run) => run())
    setTesting(false)
    if (settled?.status !== "fulfilled") {
      showToast({
        type: "error",
        message: messageFrom(settled?.reason, "Couldn't send a test"),
      })
      return
    }
    const { devices, failed, sent } = settled.value
    const yours = devices === 1 ? "your device" : `your ${devices} devices`
    showToast(
      failed.length > 0
        ? {
            type: "error",
            message: `${failed.join(", ")} couldn't send to ${devices === 1 ? yours : `all ${devices} of your devices`}`,
          }
        : {
            type: "success",
            message: `Test sent to ${yours} by ${sent.join(", ")}`,
          }
    )
  }
  return (
    <div className="border-b last:border-b-0">
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 px-4 py-3">
        <div className="min-w-0 flex-1 basis-80">
          <h3 className="text-sm font-medium">Relays watch Kiln</h3>
          <p className="mt-1 text-xs leading-5 text-muted-foreground">
            When Kiln stops working for three minutes, Relays push that to its
            platform admins. {data ? <Devices state={data} /> : null}
          </p>
        </div>
        {data && data.watchers.length > 0 ? (
          <Button
            disabled={testing}
            size="sm"
            type="button"
            variant="outline"
            onClick={() => void test()}
          >
            {testing ? "Sending…" : "Send a test"}
          </Button>
        ) : null}
      </div>
      {data && data.watchers.length > 0 ? (
        <ul
          aria-label="Relays that watch Kiln"
          className="divide-y divide-border/60 border-t bg-background/35"
        >
          {data.watchers.map((watcher) => (
            <WatcherRow key={watcher.id} watcher={watcher} />
          ))}
        </ul>
      ) : null}
    </div>
  )
})

function Devices({ state: { devices, watchers } }: { state: KilnWatchState }) {
  if (watchers.length === 0) {
    return "No Relay can now: it takes a connected one that a platform admin is in charge of."
  }
  if (devices > 0) {
    return `${devices} ${devices === 1 ? "device gets" : "devices get"} it.`
  }
  return (
    <span className="text-amber-600 dark:text-amber-400">
      No device gets it yet. Turn on push notifications in{" "}
      <Link className="font-medium underline" to="/settings/notifications">
        your settings
      </Link>
      .
    </span>
  )
}

const states = {
  blind: { label: "Can’t tell", tone: "warning" },
  down: { label: "Kiln is down", tone: "danger" },
  failing: { label: "Not answering", tone: "danger" },
  recovering: { label: "Recovering", tone: "info" },
  waiting: { label: "Starting", tone: "info" },
  watching: { label: "Watching", tone: "success" },
} as const satisfies Record<
  KilnWatcher["state"],
  { label: string; tone: string }
>

const WatcherRow = React.memo(function WatcherRow({
  watcher: { addressKnown, besideHearth, name, problem, state },
}: {
  watcher: KilnWatcher
}) {
  // What it would notice, which for some is only a part.
  const sees = [
    ...(besideHearth ? ["Hearth’s container"] : []),
    ...(addressKnown ? ["Kiln’s address"] : []),
  ]
  return (
    <li className="px-4 py-2.5">
      <div className="flex min-h-5 items-center gap-2 text-xs">
        <RelayKindIcon className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 truncate font-medium">{name}</span>
        <span className="ml-auto min-w-0 truncate text-muted-foreground">
          {sees.join(" and ")}
        </span>
        <StatusIndicator status={states[state]} />
      </div>
      {problem ? (
        <p className="mt-1 pl-5.5 text-xs leading-5 text-muted-foreground">
          {problem}
        </p>
      ) : null}
    </li>
  )
})
