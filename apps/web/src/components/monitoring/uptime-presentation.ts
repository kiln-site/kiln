import type { IdentityStatusPresentation } from "@/components/identity-name"
import type { AppUptime } from "@/lib/uptime"

/** How an App's uptime reads as a status. */
export function uptimeStatus(
  uptime: Pick<AppUptime, "checkedAt" | "detail" | "settings" | "state">
): IdentityStatusPresentation {
  if (!uptime.settings.enabled) return { label: "Off", tone: "neutral" }
  switch (uptime.state) {
    case "up":
      return { label: "Up", tone: "success" }
    case "down":
      return { label: "Down", tone: "danger" }
    case "paused":
      return { label: "Stopped", tone: "neutral" }
    case "unknown":
      return uptime.checkedAt === null
        ? { label: "Waiting for a check", tone: "neutral" }
        : { label: "Not reached yet", tone: "warning" }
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
