import * as React from "react"
import { Route, WifiOff } from "lucide-react"

import type { ConsoleStreamSnapshot } from "@/components/console/console-stores"
import { OverlayNotice } from "@/components/overlay-notice"
import { readDismissedIds, saveDismissedIds } from "@/lib/dismissed-ids"

const dismissedStorageKey = "kiln.consoleFallbackNotice.dismissed"

/**
 * Says over a console's output when it may be behind, or when it comes
 * through Hearth because connecting to the Relay directly failed. A Relay set
 * to go through Hearth is working as intended and says nothing.
 */
export const ConsoleConnectionNotice = React.memo(
  function ConsoleConnectionNotice({
    connection,
    error,
    fallbackRelayId,
  }: Pick<ConsoleStreamSnapshot, "connection" | "error" | "fallbackRelayId">) {
    if (connection === "live") {
      return fallbackRelayId ? (
        <FallbackNotice key={fallbackRelayId} relayId={fallbackRelayId} />
      ) : null
    }
    if (connection === "unavailable") {
      return (
        <OverlayNotice
          key="unavailable"
          icon={offlineIcon}
          message={error ?? "Disconnected"}
        />
      )
    }
    return (
      <TryingNotice
        key="trying"
        message={
          connection === "reconnecting" ? "Reconnecting…" : "Connecting…"
        }
      />
    )
  }
)

// Once closed, it stays closed for this Relay in this browser.
function FallbackNotice({ relayId }: { relayId: string }) {
  const [dismissed] = React.useState(() =>
    readDismissedIds(dismissedStorageKey).has(relayId)
  )
  if (dismissed) return null
  return (
    <OverlayNotice
      icon={fallbackIcon}
      message="Connected through Hearth · direct connection failed"
      tone="info"
      onDismiss={() =>
        saveDismissedIds(
          dismissedStorageKey,
          readDismissedIds(dismissedStorageKey).add(relayId)
        )
      }
    />
  )
}

// Most connections are made before this is worth saying.
function TryingNotice({ message }: { message: string }) {
  const [visible, setVisible] = React.useState(false)
  React.useEffect(() => {
    const timer = window.setTimeout(() => setVisible(true), 500)
    return () => window.clearTimeout(timer)
  }, [])
  return visible ? <OverlayNotice loading message={message} /> : null
}

const fallbackIcon = <Route className="size-3 shrink-0" />
const offlineIcon = <WifiOff className="size-3 shrink-0" />
