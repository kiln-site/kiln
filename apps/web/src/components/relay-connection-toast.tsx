import * as React from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useRouter } from "@tanstack/react-router"
import { Effect } from "effect"
import { LoaderCircle, ServerOff, Wifi, WifiOff } from "lucide-react"

import { dismissToast, showToast } from "@workspace/ui/components/sonner"

import { RelayToastTitle } from "@/components/relay-toast-title"
import {
  relayReachabilityQueryOptions,
  type RelayReachability,
} from "@/lib/query-options"
import {
  applicationConnectionToastId,
  applicationReconnectedToastId,
  consumeRelayUpdateReconnect,
  isHearthSystemUpdateActive,
  isRelaySystemUpdateActive,
  noteRelayDisconnectedDuringUpdate,
  noteRelayReconnectedDuringUpdate,
  relayDisconnectToastId,
  relayReconnectToastId,
} from "@/lib/system-update-presence"

const emptyRelayStates: RelayReachability = []
// Relay links drop and come back within seconds many times a day; only a
// Relay still away after this long is worth interrupting someone for.
const relayDisconnectToastGraceMs = 5_000

type ApplicationConnectionState =
  | "connected"
  | "connecting"
  | "offline"
  | "unavailable"

export const RelayConnectionToastMonitor = React.memo(
  function RelayConnectionToastMonitor() {
    const router = useRouter()
    const queryClient = useQueryClient()
    // Reachability only: the toasts never need any Relay's workloads.
    const connectionQuery = useQuery(relayReachabilityQueryOptions())
    const relays = connectionQuery.data ?? emptyRelayStates

    useApplicationConnectionToasts({
      isError: connectionQuery.isError,
      refetch: connectionQuery.refetch,
    })
    const previousStatuses = React.useRef(
      new Map<string, RelayReachability[number]["status"]>()
    )
    // Relays whose connection toasts were held back for an update.
    const previouslyUpdating = React.useRef(new Set<string>())
    const activeToastIds = React.useRef(new Set<string>())
    // Relays that dropped and are not yet away long enough for a toast.
    const graceTimers = React.useRef(new Map<string, number>())
    const cleanupTimer = React.useRef<number | undefined>(undefined)

    React.useEffect(() => {
      if (cleanupTimer.current !== undefined) {
        window.clearTimeout(cleanupTimer.current)
        cleanupTimer.current = undefined
      }

      return () => {
        cleanupTimer.current = window.setTimeout(() => {
          cleanupTimer.current = undefined
          previousStatuses.current.clear()
          previouslyUpdating.current.clear()
          for (const timer of graceTimers.current.values()) {
            window.clearTimeout(timer)
          }
          graceTimers.current.clear()
          for (const toastId of activeToastIds.current) dismissToast(toastId)
          activeToastIds.current.clear()
        }, 0)
      }
    }, [])

    React.useEffect(() => {
      const cancelGrace = (relayId: string): boolean => {
        const timer = graceTimers.current.get(relayId)
        if (timer === undefined) return false
        window.clearTimeout(timer)
        graceTimers.current.delete(relayId)
        return true
      }
      const showDisconnectToast = (relay: RelayReachability[number]) => {
        const disconnectToastId = relayDisconnectToastId(relay.id)
        activeToastIds.current.add(disconnectToastId)
        showToast({
          type: "warning",
          message: <RelayToastTitle name={relay.name} state="disconnected" />,
          id: disconnectToastId,
          icon: (
            <WifiOff className="size-4 text-amber-300 light:text-amber-700" />
          ),
          description: "Kiln will keep trying to reconnect...",
          duration: Infinity,
          action: {
            label: "View Relays",
            onClick: () => void router.navigate({ to: "/infra/relays" }),
          },
        })
      }
      const startGrace = (relayId: string) => {
        graceTimers.current.set(
          relayId,
          window.setTimeout(() => {
            graceTimers.current.delete(relayId)
            // The cache, not this effect's last run: its subscribers hear
            // of a push a tick after it lands.
            const latest = queryClient
              .getQueryData(relayReachabilityQueryOptions().queryKey)
              ?.find((candidate) => candidate.id === relayId)
            if (!latest) return
            if (latest.status === "connected") {
              // Back, and this effect has yet to see it: a later drop
              // waits a grace period of its own.
              startGrace(relayId)
              return
            }
            if (latest.updating || isRelaySystemUpdateActive(relayId)) {
              // An update began while it was away; its return is the
              // update's, as when the drop is seen during one.
              previouslyUpdating.current.add(relayId)
              noteRelayDisconnectedDuringUpdate(relayId)
              return
            }
            showDisconnectToast(latest)
          }, relayDisconnectToastGraceMs)
        )
      }

      const nextStatuses = new Map<
        string,
        RelayReachability[number]["status"]
      >()
      const nextUpdating = new Set<string>()

      for (const relay of relays) {
        const disconnectToastId = relayDisconnectToastId(relay.id)
        const reconnectToastId = relayReconnectToastId(relay.id)
        const previousStatus = previousStatuses.current.get(relay.id)
        // Hearth sees it updating, or this tab started or follows its update.
        const updating = relay.updating || isRelaySystemUpdateActive(relay.id)
        const wasUpdating = previouslyUpdating.current.has(relay.id)
        nextStatuses.set(relay.id, relay.status)

        if (updating) {
          cancelGrace(relay.id)
          nextUpdating.add(relay.id)
          dismissToast(disconnectToastId)
          dismissToast(reconnectToastId)
          activeToastIds.current.delete(disconnectToastId)
          if (relay.status === "unreachable") {
            noteRelayDisconnectedDuringUpdate(relay.id)
          } else if (previousStatus === "unreachable") {
            noteRelayReconnectedDuringUpdate(relay.id)
          }
        } else if (
          relay.status === "unreachable" &&
          // Still away once its update stopped holding the toast back, as
          // when Hearth stops counting a Relay away too long as updating.
          (previousStatus !== relay.status || wasUpdating)
        ) {
          // Its reconnecting is told now, not taken as the update's.
          consumeRelayUpdateReconnect(relay.id)
          dismissToast(reconnectToastId)
          // A drop seen as it happens waits out the grace period; a Relay
          // already away when first seen, or after its update, is told now.
          if (previousStatus !== "connected") {
            showDisconnectToast(relay)
          } else if (!graceTimers.current.has(relay.id)) {
            startGrace(relay.id)
          }
        } else if (
          relay.status === "connected" &&
          previousStatus === "unreachable"
        ) {
          // Back within the grace period: nothing was told, nothing to undo.
          if (cancelGrace(relay.id)) continue
          dismissToast(disconnectToastId)
          activeToastIds.current.delete(disconnectToastId)
          if (consumeRelayUpdateReconnect(relay.id)) continue
          showToast({
            type: "success",
            message: <RelayToastTitle name={relay.name} state="reconnected" />,
            id: reconnectToastId,
            icon: (
              <Wifi className="size-4 text-emerald-400 light:text-emerald-700" />
            ),
            description: "Hearth is receiving live Relay data again.",
            duration: 4_000,
          })
        }
      }

      for (const relayId of previousStatuses.current.keys()) {
        if (nextStatuses.has(relayId)) continue
        cancelGrace(relayId)
        const disconnectToastId = relayDisconnectToastId(relayId)
        dismissToast(disconnectToastId)
        dismissToast(relayReconnectToastId(relayId))
        activeToastIds.current.delete(disconnectToastId)
        consumeRelayUpdateReconnect(relayId)
      }

      previousStatuses.current = nextStatuses
      previouslyUpdating.current = nextUpdating
    }, [queryClient, relays, router])

    return null
  }
)

function useApplicationConnectionToasts({
  isError,
  refetch,
}: {
  isError: boolean
  refetch: () => Promise<unknown>
}) {
  const [browserOnline, setBrowserOnline] = React.useState(
    () => typeof navigator === "undefined" || navigator.onLine
  )
  const [hearthReachable, setHearthReachable] = React.useState(() => !isError)
  const [verifyingConnection, setVerifyingConnection] = React.useState(false)
  const previousState = React.useRef<ApplicationConnectionState | null>(null)
  const updateDisconnected = React.useRef(false)
  const previousQueryError = React.useRef(isError)
  const mounted = React.useRef(true)
  const cleanupTimer = React.useRef<number | undefined>(undefined)

  const retry = React.useCallback(async () => {
    setVerifyingConnection(true)
    const reachable = await checkHearthConnection()
    if (!mounted.current) return

    setHearthReachable(reachable)
    setVerifyingConnection(false)
    if (reachable) void refetch()
  }, [refetch])

  React.useEffect(() => {
    if (previousQueryError.current === isError) return
    previousQueryError.current = isError
    setHearthReachable(!isError)
  }, [isError])

  React.useEffect(() => {
    mounted.current = true
    const handleOffline = () => {
      setVerifyingConnection(false)
      setBrowserOnline(false)
    }
    const handleOnline = () => {
      setBrowserOnline(true)
      void retry()
    }

    window.addEventListener("offline", handleOffline)
    window.addEventListener("online", handleOnline)
    return () => {
      mounted.current = false
      window.removeEventListener("offline", handleOffline)
      window.removeEventListener("online", handleOnline)
    }
  }, [retry])

  const state: ApplicationConnectionState = !browserOnline
    ? "offline"
    : verifyingConnection
      ? "connecting"
      : hearthReachable
        ? "connected"
        : "unavailable"

  React.useEffect(() => {
    const previous = previousState.current
    if (previous === state) return
    previousState.current = state

    dismissToast(applicationReconnectedToastId)

    if (isHearthSystemUpdateActive() && state !== "offline") {
      dismissToast(applicationConnectionToastId)
      updateDisconnected.current = state !== "connected"
      return
    }

    if (state === "offline") {
      showToast({
        type: "error",
        message: "You're offline",
        id: applicationConnectionToastId,
        icon: <WifiOff className="size-4 text-destructive" />,
        description:
          "Check your network connection. Kiln will reconnect automatically.",
        duration: Infinity,
      })
      return
    }

    if (state === "connecting") {
      showToast({
        type: "loading",
        message: "Reconnecting to Kiln",
        id: applicationConnectionToastId,
        icon: <LoaderCircle className="size-4 animate-spin text-primary-ink" />,
        description: "Checking whether Hearth is available...",
        duration: Infinity,
      })
      return
    }

    if (state === "unavailable") {
      showToast({
        type: "error",
        message: "Unable to connect to Kiln",
        id: applicationConnectionToastId,
        icon: <ServerOff className="size-4 text-destructive" />,
        description:
          "Hearth isn't responding. Kiln will keep trying automatically.",
        duration: Infinity,
        action: {
          label: "Try again",
          onClick: () => void retry(),
        },
      })
      return
    }

    dismissToast(applicationConnectionToastId)
    if (previous && previous !== "connected") {
      if (updateDisconnected.current) {
        updateDisconnected.current = false
        return
      }
      showToast({
        type: "success",
        message: "Connected to Kiln",
        id: applicationReconnectedToastId,
        icon: (
          <Wifi className="size-4 text-emerald-400 light:text-emerald-700" />
        ),
        description: "Hearth is available again.",
        duration: 4_000,
      })
    }
  }, [retry, state])

  React.useEffect(() => {
    if (cleanupTimer.current !== undefined) {
      window.clearTimeout(cleanupTimer.current)
      cleanupTimer.current = undefined
    }

    return () => {
      cleanupTimer.current = window.setTimeout(() => {
        cleanupTimer.current = undefined
        previousState.current = null
        dismissToast(applicationConnectionToastId)
        dismissToast(applicationReconnectedToastId)
      }, 0)
    }
  }, [])
}

async function checkHearthConnection(): Promise<boolean> {
  return Effect.runPromise(
    Effect.tryPromise({
      try: () =>
        fetch("/api/health", {
          cache: "no-store",
          signal: AbortSignal.timeout(4_000),
        }),
      catch: (cause) => cause,
    }).pipe(
      Effect.map((response) => response.ok),
      Effect.orElseSucceed(() => false)
    )
  )
}
