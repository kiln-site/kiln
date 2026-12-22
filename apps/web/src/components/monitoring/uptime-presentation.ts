import type { IdentityStatusPresentation } from "@/components/identity-name"
import type {
  AppUptime,
  RelayUptime,
  Uptime,
  UptimePreferences,
} from "@/lib/uptime"

export const uptimeIntervalLabels: Record<
  UptimePreferences["intervalSeconds"],
  string
> = {
  30: "30 seconds",
  60: "Minute",
  300: "5 minutes",
  900: "15 minutes",
}

/** How an App's uptime reads as a status. */
export function appUptimeStatus(uptime: AppUptime): IdentityStatusPresentation {
  if (!uptime.settings.enabled) return { label: "Off", tone: "neutral" }
  // It says why when nobody stopped the App itself.
  return uptimeStatus(uptime, uptime.detail ? "Paused" : "Stopped")
}

/** How a Relay's uptime reads as a status. */
export function relayUptimeStatus(
  uptime: RelayUptime
): IdentityStatusPresentation {
  return relayReconnecting(uptime)
    ? { label: "Reconnecting", tone: "warning" }
    : uptimeStatus(uptime, "Paused")
}

/** Whether Hearth lost a Relay just now, which may not last. */
export function relayReconnecting({
  detail,
  state,
}: Pick<Uptime, "detail" | "state">): boolean {
  return state === "up" && detail !== null
}

// With a word for what someone stopped.
function uptimeStatus(
  {
    checkedAt,
    reached,
    state,
  }: Pick<Uptime, "checkedAt" | "reached" | "state">,
  pausedLabel: string
): IdentityStatusPresentation {
  switch (state) {
    case "up":
      return { label: "Up", tone: "success" }
    case "down":
      return { label: "Down", tone: "danger" }
    case "paused":
      return { label: pausedLabel, tone: "neutral" }
    case "unknown":
      if (checkedAt === null)
        return { label: "Waiting for a check", tone: "neutral" }
      return {
        label: reached ? "Can't tell" : "Not reached yet",
        tone: "warning",
      }
  }
}

/** Where an App was last checked from, in a few words. */
export function vantageSummary({
  vantages,
}: Pick<AppUptime, "vantages">): string | null {
  if (!vantages.length) return null
  if (vantages.some(({ self }) => self)) return "Its own Relay"
  return vantages.length === 1 ? "1 Relay" : `${vantages.length} Relays`
}
