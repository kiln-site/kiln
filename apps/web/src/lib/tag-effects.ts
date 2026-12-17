import {
  schedulePresetFromCron,
  schedulePresetLabel,
} from "@/lib/schedule-timing"

/** A step a tag-following schedule runs: a backup or a power action. */
export type TagEffectStep = "backup" | "restart" | "start" | "stop"

/**
 * One thing tagging an instance sets off. Each feature that acts on tags adds
 * its own kind here, and the picker shows it.
 */
export type TagEffect =
  | {
      kind: "schedule"
      cron: string
      enabled: boolean
      name: string
      steps: Array<TagEffectStep>
    }
  | { kind: "retention"; days: number }

/** What an effect is about, which picks its icon. */
export type TagEffectTopic = "backup" | "power" | "retention"

export type TagEffectLine = {
  /** What it's about, the first one first: a backup, then a restart. */
  topics: Array<TagEffectTopic>
  text: string
}

const verbs: Record<TagEffectStep, string> = {
  backup: "backs up",
  restart: "restarts",
  start: "starts",
  stop: "stops",
}

/**
 * Each effect as a sentence, such as "Backs up every day at 2:00 AM", in the
 * viewer's time zone.
 */
export function tagEffectLines(
  effects: ReadonlyArray<TagEffect>,
  timeZone: string
): Array<TagEffectLine> {
  const now = Date.now()
  return effects.flatMap((effect): Array<TagEffectLine> => {
    if (effect.kind === "retention")
      return [
        {
          topics: ["retention"],
          text: `Keeps backups at least ${effect.days} ${
            effect.days === 1 ? "day" : "days"
          }`,
        },
      ]
    const steps = effect.steps.filter(
      (step, index) => step !== effect.steps[index - 1]
    )
    if (!steps.length) return []
    const preset = schedulePresetFromCron(effect.cron, timeZone, now)
    const timing = preset
      ? lowerFirst(schedulePresetLabel(preset))
      : "on a custom schedule"
    const action = steps.map((step) => verbs[step]).join(", then ")
    return [
      {
        topics: [
          ...new Set(
            steps.map((step): TagEffectTopic =>
              step === "backup" ? "backup" : "power"
            )
          ),
        ],
        text: `${upperFirst(action)} ${timing}${effect.enabled ? "" : " (paused)"}`,
      },
    ]
  })
}

/** Every topic the lines touch, once each, in order. */
export function tagEffectTopics(lines: ReadonlyArray<TagEffectLine>) {
  return [...new Set(lines.flatMap((line) => line.topics))]
}

function upperFirst(value: string) {
  return value.charAt(0).toUpperCase() + value.slice(1)
}

function lowerFirst(value: string) {
  return value.charAt(0).toLowerCase() + value.slice(1)
}
