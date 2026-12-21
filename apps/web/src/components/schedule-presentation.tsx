import * as React from "react"
import {
  BrushCleaning,
  Code2,
  Download,
  FolderSync,
  ListTodo,
  Power,
  RefreshCw,
  Rocket,
  ShieldCheck,
  Timer,
} from "lucide-react"
import { scopeType } from "@workspace/contracts/instance-kind"
import {
  runsInHearth,
  type ScheduleAction,
  type ScheduleTarget,
} from "@workspace/contracts/schedules"
import { Button } from "@workspace/ui/components/button"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip"
import { cn } from "@workspace/ui/lib/utils"
import { BackupIcon } from "@/components/backup-icon"
import { HearthMark } from "@/components/hearth-mark"
import {
  useScheduleScope,
  type ScheduleScope,
} from "@/components/schedule-scope"
import { useKilnAutomationsHidden } from "@/lib/kiln-automations-hidden"
import { kilnAutomation } from "@/lib/system-schedules"
import type { getSchedules } from "@/server/schedules"

export type Schedule = Awaited<ReturnType<typeof getSchedules>>[number]

export const actionDetails = {
  console_command: {
    label: "Command",
    icon: Code2,
    description: "Run a console or shell command",
  },
  backup: {
    label: "Backup",
    icon: BackupIcon,
    description: "Create a backup to a destination",
  },
  power: {
    label: "Power",
    icon: Power,
    description: "Start, stop, or restart instances",
  },
  wait: {
    label: "Wait",
    icon: Timer,
    description: "Pause before the next action",
  },
  deploy: {
    label: "Deploy",
    icon: Rocket,
    description: "Redeploy an instance",
  },
  check_updates: {
    label: "Check for updates",
    icon: RefreshCw,
    description: "Check Kiln or instance versions",
  },
  security_scan: {
    label: "Security scan",
    icon: ShieldCheck,
    description: "Scan vulnerabilities or refresh inventory",
  },
  docker_cleanup: {
    label: "Docker cleanup",
    icon: BrushCleaning,
    description: "Remove unused images and build cache",
  },
  sync: {
    label: "Sync",
    icon: FolderSync,
    description: "Sync files from GitHub",
  },
  run_schedule: {
    label: "Run schedule",
    icon: ListTodo,
    description: "Run another schedule and wait",
  },
  update_kiln: {
    label: "Update Kiln",
    icon: Download,
    description: "Update Hearth and all Relays",
  },
}

export function ActionIcon({
  type,
  className,
}: {
  type: ScheduleAction["type"]
  className?: string
}) {
  const Icon = actionDetails[type].icon
  return <Icon className={className} aria-hidden="true" />
}

export function scheduleNextRun(
  schedule: Schedule,
  scope: ScheduleScope | null,
  notBefore = 0
) {
  if (!schedule.enabled) return null
  if (schedule.hearthNextRunAt != null)
    return schedule.hearthNextRunAt && schedule.hearthNextRunAt >= notBefore
      ? new Date(schedule.hearthNextRunAt)
      : null

  // A schedule can span several Relays, each with its own reported clock.
  const relays = scope
    ? new Set(
        schedule.targets
          .filter((target) => scheduleTargetMatchesScope(target, scope, true))
          .map((target) => target.relayId)
      )
    : null
  let earliest: Date | null = null
  // An offline Relay can retain a past time, or one for a previous revision.
  for (const { nextRunAt, relayId, status } of schedule.deployments) {
    if (status !== "applied" || !nextRunAt || (relays && !relays.has(relayId)))
      continue
    const next = new Date(nextRunAt)
    if (next.getTime() < notBefore) continue
    if (!earliest || next < earliest) earliest = next
  }
  return earliest
}

export function useScopedSchedules(schedules: Schedule[]) {
  const selectedScope = useScheduleScope()
  const [kilnHidden, setKilnHidden] = useKilnAutomationsHidden()
  // The Kiln button shows while any Kiln automation exists; the empty state
  // points to it only when it is what hides this scope's schedules.
  const { hasKilnAutomations, kilnHidesScoped, scopedSchedules } =
    React.useMemo(() => {
      const hasAny = schedules.some(kilnAutomation)
      if (!selectedScope && !(kilnHidden && hasAny))
        return {
          hasKilnAutomations: hasAny,
          kilnHidesScoped: false,
          scopedSchedules: schedules,
        }
      let hidesAny = false
      const visible = schedules.filter((schedule) => {
        if (selectedScope && !scheduleMatchesScope(schedule, selectedScope))
          return false
        if (!kilnHidden || !kilnAutomation(schedule)) return true
        hidesAny = true
        return false
      })
      return {
        hasKilnAutomations: hasAny,
        kilnHidesScoped: hidesAny,
        scopedSchedules: visible,
      }
    }, [kilnHidden, schedules, selectedScope])
  return {
    selectedScope,
    kilnHidden,
    setKilnHidden,
    hasKilnAutomations,
    kilnHidesScoped,
    scopedSchedules,
  }
}

function scheduleMatchesScope(
  schedule: Pick<Schedule, "targets" | "actions">,
  scope: ScheduleScope
) {
  const onRelay = !runsInHearth(schedule.actions)
  return schedule.targets.some((target) =>
    scheduleTargetMatchesScope(target, scope, onRelay)
  )
}

export function scheduleRunMatchesScope(
  run: Schedule["runs"][number],
  scope: ScheduleScope | null
) {
  return (
    !scope ||
    run.targetRuns.some(({ target }) =>
      scheduleTargetMatchesScope(target, scope, run.relayId === target.relayId)
    )
  )
}

function scheduleTargetMatchesScope(
  target: ScheduleTarget,
  scope: ScheduleScope,
  onRelay: boolean
) {
  const kind = scope.kind ?? "server"
  // A Kiln backup belongs to its executing Relay. A Hearth action's
  // Kiln target only uses that Relay as an anchor for the installation.
  if (kind === "relay") {
    if (target.kind !== "node" && !(onRelay && target.kind === "relay"))
      return false
  } else if (target.kind !== scopeType(kind)) return false
  return (
    !("id" in scope) ||
    (target.id === scope.id && target.relayId === scope.relayId)
  )
}

export const HideKilnAutomationsButton = React.memo(
  function HideKilnAutomationsButton({
    hidden,
    onHiddenChange,
  }: {
    hidden: boolean
    onHiddenChange: (hidden: boolean) => void
  }) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            size="icon"
            variant="outline"
            aria-label="Hide Kiln automations"
            aria-pressed={hidden}
            className={cn(
              hidden &&
                "border-primary/45 bg-primary/8 text-primary-ink hover:border-primary/55 hover:bg-primary/12 hover:text-primary-ink"
            )}
            onClick={() => onHiddenChange(!hidden)}
          >
            <HearthMark className="size-4" />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom" sideOffset={6}>
          {hidden ? "Kiln automations hidden" : "Hide Kiln automations"}
        </TooltipContent>
      </Tooltip>
    )
  }
)
