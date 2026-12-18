import type { TagPolicy } from "@/lib/backup-limits"
import { formatBytes } from "@/lib/format-bytes"
import type { InstanceKind } from "@workspace/contracts"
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
  | { kind: "policy"; name: string; excluded: boolean }
  | { kind: "retention"; policy: TagPolicy }
  | { kind: "variables"; names: Array<string> }

/** What can be tagged: an instance, or one backup. */
export type TagSubjectKind = InstanceKind | "backup"

// What each effect reaches. A tag schedule runs on game servers, Apps and
// databases, never a Relay's hosted instances or a tunnel. Retention applies to a
// backup tagged itself, or through its game server or database; App volumes
// can be shared. Tag-scoped variables are for Apps.
const reaches: Record<TagEffect["kind"], ReadonlyArray<TagSubjectKind>> = {
  policy: ["server", "app", "database"],
  schedule: ["server", "app", "database"],
  retention: ["server", "database", "backup"],
  variables: ["app"],
}

/** What an effect is about, which picks its icon. */
export type TagEffectTopic =
  | "policy"
  | "backup"
  | "power"
  | "retention"
  | "variables"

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
 * viewer's time zone. Given what's being tagged, only the effects that reach
 * at least one of those kinds.
 */
export function tagEffectLines(
  effects: ReadonlyArray<TagEffect>,
  timeZone: string,
  kinds?: ReadonlyArray<TagSubjectKind>
): Array<TagEffectLine> {
  const now = Date.now()
  return effects.flatMap((effect): Array<TagEffectLine> => {
    if (kinds && !reaches[effect.kind].some((kind) => kinds.includes(kind)))
      return []
    if (effect.kind === "policy")
      return [
        {
          topics: ["policy"],
          text: effect.excluded
            ? `Excluded from “${effect.name}”`
            : `Targeted by “${effect.name}”`,
        },
      ]
    if (effect.kind === "retention")
      return [
        {
          topics: ["retention"],
          text: tagRetentionText(effect.policy),
        },
      ]
    if (effect.kind === "variables")
      return [{ topics: ["variables"], text: sharesText(effect.names) }]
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

// Up to three names, then how many more.
function sharesText(names: ReadonlyArray<string>) {
  const shown = names.length > 3 ? names.slice(0, 2) : names
  const rest = names.length - shown.length
  const list = rest
    ? `${shown.join(", ")} and ${rest} more`
    : shown.length > 1
      ? `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}`
      : shown[0]
  return `Shares ${list} with Apps`
}

function upperFirst(value: string) {
  return value.charAt(0).toUpperCase() + value.slice(1)
}

function lowerFirst(value: string) {
  return value.charAt(0).toLowerCase() + value.slice(1)
}

export function tagRetentionText(policy: TagPolicy) {
  const protection =
    policy.minimumDays === null
      ? ""
      : `Keeps backups at least ${policy.minimumDays} ${policy.minimumDays === 1 ? "day" : "days"}, within platform limits`
  if (policy.adminQuantityLimit === 0)
    return "Backups disabled by platform ceiling"
  const describe = (
    n: number | null,
    size: number | null,
    days: number | null
  ) =>
    [
      n === null ? null : `${n} ${n === 1 ? "backup" : "backups"}`,
      size === null ? null : formatBytes(size),
      days === null ? null : `${days} ${days === 1 ? "day" : "days"}`,
    ]
      .filter(Boolean)
      .join(" · ")
  const defaults = describe(
    policy.quantityLimit,
    policy.sizeLimitBytes,
    policy.retentionDays
  )
  const ceiling = describe(
    policy.adminQuantityLimit,
    policy.adminSizeLimitBytes,
    policy.adminRetentionDays
  )
  return [
    protection,
    defaults && `Retention defaults · ${defaults}`,
    ceiling && `Platform ceiling · ${ceiling}`,
  ]
    .filter(Boolean)
    .join(" / ")
}
