import {
  scheduleRunsWithin,
  scheduleTargetKey,
  type ScheduleAction,
  type ScheduleDefinition,
  type ScheduleTarget,
} from "@workspace/contracts/schedules"

export const systemDeleteRefusal =
  "Kiln needs this automation to run. It can’t be deleted."

/** Who owns Kiln's own automations: Kiln, not any one administrator. */
export const systemOwner = "kiln:system"
/** How many runs Hearth keeps of each of Kiln's own automations. */
export const systemHistoryLimit = 50

/**
 * An automation Kiln runs for itself. Each is an ordinary schedule of
 * ordinary actions, which Hearth creates and repairs. People may change when
 * it runs, within its bounds, and turn it off, but not delete it or change
 * what it does or what it targets.
 */
export interface SystemSchedule {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly cron: string
  /** The fewest minutes allowed between two runs. */
  readonly minMinutes: number
  /** The most minutes allowed between two runs. */
  readonly maxMinutes: number
  readonly actions: ReadonlyArray<ScheduleAction>
  /**
   * Skip an occurrence missed while Hearth was down, rather than running it
   * late: an update waits for the time people chose for it.
   */
  readonly skipsMissed?: true
  /** Kiln itself, or every game server, database and App. */
  readonly target: "kiln" | "all"
}

export const systemSchedules: ReadonlyArray<SystemSchedule> = [
  {
    id: "3126c8fb-ad64-4841-9dba-abc89257a221",
    name: "Kiln release checks",
    description:
      "Checks for Kiln releases and tells administrators about a new stable version. Update Kiln installs it.",
    cron: "*/15 * * * *",
    minMinutes: 15,
    maxMinutes: 24 * 60,
    actions: [
      { id: "58d74040-0432-476a-a823-cbd21bf083a1", type: "check_updates" },
    ],
    target: "kiln",
  },
  {
    id: "fe5edab9-b96a-4371-8a3b-19bdca18c4a7",
    name: "Update Kiln",
    description:
      "Installs a new Kiln release on Hearth and every Relay behind it, from the channel Kiln follows: stable on :latest, nightly on :latest-nightly. When Kiln is current, it does nothing.",
    cron: "30 0 * * *",
    minMinutes: 24 * 60,
    maxMinutes: 7 * 24 * 60,
    actions: [
      { id: "179dbb4d-e8f5-4670-9327-057f1453b8b9", type: "update_kiln" },
    ],
    skipsMissed: true,
    target: "kiln",
  },
  {
    id: "d5edad38-5e8b-4e4e-948e-a8e7625a929b",
    name: "Instance update checks",
    description:
      "Checks every game server, database and App for a newer image, and starts the updates each is set to take on its own.",
    cron: "0 * * * *",
    minMinutes: 60,
    maxMinutes: 24 * 60,
    actions: [
      { id: "dd7a828b-1748-4d2a-85f0-a52aff5f860d", type: "check_updates" },
    ],
    target: "all",
  },
  {
    id: "cc7938f3-9d7f-4bf0-9f54-9ef1e075bf66",
    name: "Security inventory",
    description:
      "Lists the packages installed on each Relay's host, so security scans see what changed outside Kiln.",
    cron: "30 2 * * *",
    minMinutes: 6 * 60,
    maxMinutes: 24 * 60,
    actions: [
      {
        id: "57ef3e39-b226-473e-a701-186dda5d318a",
        mode: "inventory",
        type: "security_scan",
      },
    ],
    target: "kiln",
  },
  {
    id: "086139ea-7839-4b86-aa12-5970a1d8172c",
    name: "Vulnerability database refresh",
    description:
      "Downloads new vulnerability data and checks every inventory against it.",
    cron: "10 */6 * * *",
    minMinutes: 60,
    maxMinutes: 24 * 60,
    actions: [
      {
        id: "91663326-1c7a-4da1-a50b-40f2b9670017",
        mode: "database",
        type: "security_scan",
      },
    ],
    target: "kiln",
  },
]

/** The All instances target's name, as the picker and history show it. */
export const allInstancesName = "All instances"

export function systemSchedule(id: string) {
  return systemSchedules.find((job) => job.id === id)
}

/** Kiln's own automation, when Kiln owns this schedule. */
export function kilnAutomation(schedule: {
  readonly id: string
  readonly createdBy: string
}) {
  return schedule.createdBy === systemOwner
    ? systemSchedule(schedule.id)
    : undefined
}

/** The targets a Kiln automation runs on, given the Relay on Kiln's host. */
export function systemScheduleTargets(
  job: SystemSchedule,
  kilnRelayId: string
): Array<ScheduleTarget> {
  switch (job.target) {
    case "kiln":
      return [
        { id: kilnRelayId, kind: "relay", name: "Kiln", relayId: kilnRelayId },
      ]
    case "all":
      return [
        {
          id: kilnRelayId,
          kind: "all",
          name: allInstancesName,
          relayId: kilnRelayId,
        },
      ]
  }
}

function minutesLabel(minutes: number) {
  if (minutes % (24 * 60) === 0) {
    const days = minutes / (24 * 60)
    return days === 1 ? "once a day" : `every ${days} days`
  }
  if (minutes % 60 === 0) {
    const hours = minutes / 60
    return hours === 1 ? "every hour" : `every ${hours} hours`
  }
  return `every ${minutes} minutes`
}

/** "Runs at most every 15 minutes and at least once a day." */
export function systemTimingBounds(job: SystemSchedule) {
  return `Runs at most ${minutesLabel(job.minMinutes)} and at least ${minutesLabel(job.maxMinutes)}.`
}

/**
 * Why a cron expression falls outside a Kiln automation's bounds, or null
 * when it doesn't. Kiln needs these to run often enough, and no more often
 * than its services allow.
 */
export function systemTimingIssue(
  job: SystemSchedule,
  cron: string,
  from: number = Date.now()
): string | null {
  const within = scheduleRunsWithin(cron, from, {
    minGapMs: job.minMinutes * 60_000,
    maxGapMs: job.maxMinutes * 60_000,
  })
  if (!within)
    return `Choose a time that ${systemTimingBounds(job).replace(/^Runs/u, "runs")}`
  return null
}

/** JSON with sorted keys, to compare what two definitions say. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.entries(item).sort(([a], [b]) => a.localeCompare(b))
        )
      : item
  )
}

export type SystemSchedulePlan = Pick<
  ScheduleDefinition,
  "actions" | "continueOnFailure" | "cron" | "enabled" | "name" | "targets"
>

/**
 * Why an edit of a Kiln automation can't be saved, or null when it only
 * changes its timing, within its bounds.
 */
export function systemEditIssue(
  job: SystemSchedule,
  existing: SystemSchedulePlan,
  next: SystemSchedulePlan & { readonly tagIds?: ReadonlyArray<string> }
): string | null {
  const targets = (plan: SystemSchedulePlan) =>
    canonicalJson(plan.targets.map(scheduleTargetKey).sort())
  if (
    next.name !== existing.name ||
    Boolean(next.continueOnFailure) !== Boolean(existing.continueOnFailure) ||
    next.tagIds?.length ||
    canonicalJson(next.actions) !== canonicalJson(existing.actions) ||
    targets(next) !== targets(existing)
  )
    return "Kiln runs this automation. Only its timing can change."
  return systemTimingIssue(job, next.cron)
}
