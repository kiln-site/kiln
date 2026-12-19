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
import type { ScheduleAction } from "@workspace/contracts/schedules"
import { BackupIcon } from "@/components/backup-icon"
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

export function RunStatusDot({
  status,
}: {
  status: Schedule["runs"][number]["status"]
}) {
  const label = status.replaceAll("_", " ")
  return (
    <span
      className={`type-label inline-flex items-center gap-1.5 capitalize ${status === "succeeded" ? "text-emerald-400" : status === "failed" || status === "interrupted" ? "text-destructive" : status === "partial" || status === "running" ? "text-amber-300" : "text-muted-foreground"}`}
    >
      <span
        className={`size-1.5 shrink-0 rounded-full ${status === "succeeded" ? "bg-emerald-400" : status === "failed" || status === "interrupted" ? "bg-destructive" : status === "partial" || status === "running" ? `${status === "running" ? "animate-pulse " : ""}bg-amber-400` : "bg-muted-foreground"}`}
      />
      <span className="sr-only sm:not-sr-only">{label}</span>
    </span>
  )
}

export function durationLabel(durationMs: number) {
  const safeDuration = Math.max(0, durationMs)
  if (safeDuration < 1_000) return `${safeDuration} ms`
  if (safeDuration < 60_000) return `${(safeDuration / 1_000).toFixed(1)} s`
  const minutes = Math.floor(safeDuration / 60_000)
  const seconds = Math.round((safeDuration % 60_000) / 1_000)
  return `${minutes}m ${seconds}s`
}

export function scheduleNextRun(schedule: Schedule) {
  if (schedule.hearthNextRunAt != null)
    return schedule.hearthNextRunAt ? new Date(schedule.hearthNextRunAt) : null
  const times = schedule.deployments.flatMap((deployment) =>
    deployment.nextRunAt ? [new Date(deployment.nextRunAt)] : []
  )
  return (
    times.sort((left, right) => left.getTime() - right.getTime())[0] ?? null
  )
}
