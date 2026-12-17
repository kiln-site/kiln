import {
  schedulePresetFromCron,
  schedulePresetLabel,
} from "@/lib/schedule-timing"

/** A step a tag-following schedule runs: a backup or a power action. */
export type TagEffectStep = "backup" | "restart" | "start" | "stop"

/** What tagging an instance sets off. */
export type TagEffects = {
  schedules: Array<{
    cron: string
    enabled: boolean
    name: string
    steps: Array<TagEffectStep>
  }>
  retentionDays: number | null
}

const verbs: Record<TagEffectStep, string> = {
  backup: "backs up",
  restart: "restarts",
  start: "starts",
  stop: "stops",
}

/**
 * "Backs up every day at 2:00 AM · Keeps backups at least 30 days", in the
 * viewer's time zone, or "" for a tag that sets nothing off.
 */
export function tagEffectsSummary(effects: TagEffects, timeZone: string) {
  const now = Date.now()
  const parts: Array<string> = []
  for (const schedule of effects.schedules) {
    const steps = schedule.steps.filter(
      (step, index) => step !== schedule.steps[index - 1]
    )
    if (!steps.length) continue
    const preset = schedulePresetFromCron(schedule.cron, timeZone, now)
    const timing = preset
      ? lowerFirst(schedulePresetLabel(preset))
      : "on a custom schedule"
    const action = steps.map((step) => verbs[step]).join(", then ")
    parts.push(
      `${upperFirst(action)} ${timing}${schedule.enabled ? "" : " (paused)"}`
    )
  }
  if (effects.retentionDays !== null)
    parts.push(
      `Keeps backups at least ${effects.retentionDays} ${
        effects.retentionDays === 1 ? "day" : "days"
      }`
    )
  return parts.join(" · ")
}

function upperFirst(value: string) {
  return value.charAt(0).toUpperCase() + value.slice(1)
}

function lowerFirst(value: string) {
  return value.charAt(0).toLowerCase() + value.slice(1)
}
