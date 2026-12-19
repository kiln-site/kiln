import type { InstanceKind } from "@workspace/contracts"
import type { ScheduleTarget } from "@workspace/contracts/schedules"
import * as React from "react"

import type { ServerPickerOption } from "@/components/server-scope-picker"

export type ScheduleScopeKind = Exclude<InstanceKind, "tunnel">

/** One schedule target, or every target of a kind, including future ones. */
export type ScheduleScope =
  | ServerPickerOption<ScheduleScopeKind>
  | { kind: ScheduleScopeKind }

export const ScheduleScopeContext = React.createContext<ScheduleScope | null>(
  null
)

export function useScheduleScope() {
  return React.useContext(ScheduleScopeContext)
}

export function scheduleTargetKindLabel(kind: ScheduleTarget["kind"]) {
  if (kind === "instance") return "Game Server"
  if (kind === "database") return "Database"
  if (kind === "app") return "App"
  if (kind === "volume") return "Volume"
  if (kind === "relay") return "Kiln"
  if (kind === "all") return "All instances"
  return "Relay"
}

/** Carry only the instance selection across automation tabs. */
export function automationScope({
  kind,
  relay,
  target,
}: {
  kind?: ScheduleScopeKind
  relay?: string
  target?: string
}) {
  return { kind, relay, target }
}
