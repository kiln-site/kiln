import { CronExpressionParser } from "cron-parser"
import { Result } from "effect"
import { z } from "zod"

import { appServiceNameSchema } from "./app-keys.js"
import {
  normalizeScheduleCron,
  scheduleCronAliases,
  type ScheduleCronAlias,
} from "./schedule-cron.js"
import { dockerCleanupSelectionSchema } from "./docker-cleanup.js"
import { instanceIdSchema } from "./instance-id.js"
import {
  backupConsistencySchema,
  backupLocalDestinationSchema,
  backupModeSchema,
  backupResticDestinationSchema,
} from "./backups.js"

export const scheduleActionTypeSchema = z.enum([
  "console_command",
  "backup",
  "power",
  "wait",
  "deploy",
  "check_updates",
  "security_scan",
  "docker_cleanup",
  "sync",
  "run_schedule",
  "update_kiln",
])

export type ScheduleActionType = z.infer<typeof scheduleActionTypeSchema>

// An ordered sequence has one clock. A wait follows the other steps on
// either clock. Only steps described by the Relay protocol may run offline.
export const scheduleExecutors: Record<
  ScheduleActionType,
  "relay" | "hearth" | "either"
> = {
  deploy: "hearth",
  check_updates: "hearth",
  security_scan: "hearth",
  docker_cleanup: "hearth",
  sync: "hearth",
  run_schedule: "hearth",
  update_kiln: "hearth",
  console_command: "relay",
  backup: "relay",
  power: "relay",
  wait: "either",
}

export function scheduleRequiresAdmin(type: ScheduleActionType) {
  return type === "sync" || type === "run_schedule" || type === "update_kiln"
}

export function runsInHearth(actions: readonly Pick<ScheduleAction, "type">[]) {
  return actions.some((action) => scheduleExecutors[action.type] === "hearth")
}

export function scheduleExecutionIssue(
  actions: readonly ScheduleAction[],
  targets: readonly ScheduleTarget[]
) {
  const update = actions.findIndex((action) => action.type === "update_kiln")
  if (update !== -1) {
    if (update !== actions.length - 1)
      return "Update Kiln must be the final step because Hearth may restart."
    if (!targets.some((target) => target.kind === "relay"))
      return "Select Kiln to update Hearth and every Relay together."
  }
  if (
    actions.some((a) => a.type === "run_schedule") &&
    !targets.some((t) => t.kind === "relay")
  )
    return "Select Kiln to run another schedule."
  if (!runsInHearth(actions))
    return targets.some((t) => t.kind === "node")
      ? "Choose a Hearth action for Relay targets."
      : targets.some((t) => t.kind === "all")
        ? "Choose a Hearth action for All instances."
        : null
  if (
    actions.some((a) => a.type === "sync") &&
    !targets.some((t) => t.kind === "relay")
  )
    return "Select Kiln to run an existing GitHub sync."
  for (const action of actions) {
    if (action.type !== "security_scan") continue
    const selected = targets.filter((t) =>
      scheduleActionAppliesToTarget(action, t)
    )
    if (!selected.length && action.mode === "database")
      return "Select Kiln to refresh the vulnerability database."
    if (!selected.length && action.mode === "inventory")
      return "Select Kiln or a Relay to refresh software inventory."
    if (selected.length > 1 && selected.some((t) => t.kind === "relay"))
      return "Kiln scans every Relay and instance. Select it on its own."
    const nodes = new Set(
      selected.filter((t) => t.kind === "node").map((t) => t.relayId)
    )
    if (selected.some((t) => t.kind !== "node" && nodes.has(t.relayId)))
      return "A Relay scan already includes its instances."
  }
  if (targets.filter((target) => target.kind === "relay").length > 1)
    return "Select Kiln only once. Its actions cover Hearth and every Relay."
  if (actions.some((action) => scheduleExecutors[action.type] === "relay"))
    return "Keep Relay steps (Command, Backup and Power) in a separate schedule so they can run offline."
  if (
    actions.some(
      (action) =>
        action.type !== "wait" &&
        !targets.some((target) => scheduleActionAppliesToTarget(action, target))
    )
  )
    return "Choose a compatible target for each action."
  return null
}

const scheduleActionIdSchema = z.uuid()
/**
 * Set by Hearth on the command and power steps it saves, once it has checked
 * the authority each database or App the step names needs. Steps stored before
 * commands and kills reached databases lack it, whatever their
 * `targetKeys`, because they were never checked for it; they keep running
 * only where they ran before.
 */
export const scheduleActionAuthorizedTargetsSchema = z.literal(2).optional()
const scheduleActionTargetKeysSchema = z
  .array(z.string().trim().min(1).max(512))
  .max(2_000)
  .optional()

export const scheduleConsoleCommandActionSchema = z
  .object({
    authorizedTargets: scheduleActionAuthorizedTargetsSchema,
    command: z.string().trim().min(1).max(4_096),
    id: scheduleActionIdSchema,
    // The service each App target runs the command in, by target key. A
    // game server's command goes to its console, and a database's to its
    // only container.
    services: z
      .record(z.string().trim().min(1).max(512), appServiceNameSchema)
      .refine(
        (services) => Object.keys(services).length <= 2_000,
        "Too many App services"
      )
      .optional(),
    targetKeys: scheduleActionTargetKeysSchema,
    type: z.literal("console_command"),
  })
  .strict()

export const scheduleBackupActionSchema = z
  .object({
    /**
     * Whether an App is backed up live or stopped, its folder and each
     * volume it owns within one stopped window. Other kinds are always
     * backed up live; absent is live.
     */
    consistency: backupConsistencySchema.optional(),
    destination: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("local") }).strict(),
      z
        .object({
          kind: z.literal("storage"),
          storageId: instanceIdSchema,
        })
        .strict(),
    ]),
    id: scheduleActionIdSchema,
    /** Kiln's own backup is full in either. */
    mode: backupModeSchema.default("full"),
    name: z
      .string()
      .trim()
      .max(120)
      .transform((name) => name || "Scheduled backup")
      .default("Scheduled backup"),
    targetKeys: scheduleActionTargetKeysSchema,
    type: z.literal("backup"),
  })
  .strict()

export const schedulePowerActionSchema = z
  .object({
    action: z.enum(["start", "stop", "restart", "kill"]),
    authorizedTargets: scheduleActionAuthorizedTargetsSchema,
    id: scheduleActionIdSchema,
    targetKeys: scheduleActionTargetKeysSchema,
    type: z.literal("power"),
  })
  .strict()

export const scheduleWaitUnitSchema = z.enum([
  "milliseconds",
  "seconds",
  "minutes",
  "hours",
  "days",
])

export type ScheduleWaitUnit = z.infer<typeof scheduleWaitUnitSchema>

export const scheduleWaitActionSchema = z
  .object({
    duration: z
      .number()
      .int()
      .positive()
      .max(Math.floor(Number.MAX_SAFE_INTEGER / 86_400_000)),
    id: scheduleActionIdSchema,
    type: z.literal("wait"),
    unit: scheduleWaitUnitSchema.default("seconds"),
  })
  .strict()

export const scheduleActionSchema = z.discriminatedUnion("type", [
  z.strictObject({
    id: scheduleActionIdSchema,
    type: z.literal("update_kiln"),
    targetKeys: scheduleActionTargetKeysSchema,
  }),
  z.strictObject({
    id: scheduleActionIdSchema,
    type: z.literal("run_schedule"),
    targetKeys: scheduleActionTargetKeysSchema,
    referenceId: z.uuid(),
  }),
  z.strictObject({
    id: scheduleActionIdSchema,
    type: z.literal("sync"),
    targetKeys: scheduleActionTargetKeysSchema,
    referenceId: z.uuid(),
  }),
  z.strictObject({
    id: scheduleActionIdSchema,
    type: z.literal("docker_cleanup"),
    selection: dockerCleanupSelectionSchema.optional(),
    targetKeys: scheduleActionTargetKeysSchema,
  }),
  z.strictObject({
    id: scheduleActionIdSchema,
    type: z.literal("security_scan"),
    // Existing steps request a scan against the current vulnerability data.
    mode: z.enum(["scan", "inventory", "database"]).optional(),
    targetKeys: scheduleActionTargetKeysSchema,
  }),
  z.strictObject({
    id: scheduleActionIdSchema,
    type: z.literal("check_updates"),
    targetKeys: scheduleActionTargetKeysSchema,
  }),
  z.strictObject({
    id: scheduleActionIdSchema,
    type: z.literal("deploy"),
    targetKeys: scheduleActionTargetKeysSchema,
  }),
  scheduleConsoleCommandActionSchema,
  scheduleBackupActionSchema,
  schedulePowerActionSchema,
  scheduleWaitActionSchema,
])

export type ScheduleAction = z.infer<typeof scheduleActionSchema>

// A `relay` target is Kiln itself, backed up on that Relay. A `volume` is
// a Kiln volume on its Relay, which only a backup step reaches.
// A node selects the Relay itself for host operations. `all` is every game
// server, database and App on every Relay, as they are when a step runs; its
// `relayId` is Kiln's host's, as Kiln's own target's is.
export const scheduleTargetKindSchema = z.enum([
  "all",
  "node",
  "instance",
  "database",
  "app",
  "relay",
  "volume",
])

export const scheduleTargetSchema = z
  .object({
    id: z.string().min(1).max(120),
    kind: scheduleTargetKindSchema,
    name: z.string().trim().min(1).max(120),
    relayId: z.string().min(1).max(120),
  })
  .strict()

export type ScheduleTarget = z.infer<typeof scheduleTargetSchema>

export { normalizeScheduleCron, scheduleCronAliases, type ScheduleCronAlias }

// Schedules are stored and run in UTC, whatever the Relay's own time zone.
// Hearth shows their times in each viewer's browser time zone.
export function validateScheduleCron(value: string): boolean {
  return Result.isSuccess(
    Result.try(() => {
      const normalized = normalizeScheduleCron(value)
      if (normalized.split(/\s+/u).length !== 5) {
        throw new Error("Cron expression must have five fields")
      }
      CronExpressionParser.parse(normalized, {
        currentDate: new Date(),
        tz: "UTC",
      })
    })
  )
}

export function nextScheduleOccurrence(
  expression: string,
  after: Date | number | string = new Date()
): Date {
  return CronExpressionParser.parse(normalizeScheduleCron(expression), {
    currentDate: after,
    tz: "UTC",
  })
    .next()
    .toDate()
}

// One minute, hour or weekday field of numbers or day names, as values,
// ranges, steps and lists. Not `H`, which picks a different time each time
// the expression is read.
const weeklyCronField =
  /^(?:\*|\d+|[a-z]{3})(?:-(?:\d+|[a-z]{3}))?(?:\/\d+)?(?:,(?:\*|\d+|[a-z]{3})(?:-(?:\d+|[a-z]{3}))?(?:\/\d+)?)*$/iu

/**
 * Whether a cron expression runs no more often than every `minGapMs` and at
 * least every `maxGapMs`, judged over the next few weeks. Only expressions
 * that repeat every week qualify, with any day of the month in any month, so
 * those weeks show every gap there will ever be. A first run further off
 * than `maxGapMs` counts as a gap, so a yearly expression can't pass as a
 * daily one.
 */
export function scheduleRunsWithin(
  expression: string,
  after: Date | number,
  bounds: { readonly minGapMs: number; readonly maxGapMs: number }
): boolean {
  if (!validateScheduleCron(expression)) return false
  const [minute, hour, day, month, weekday] =
    normalizeScheduleCron(expression).split(/\s+/u)
  if (
    day !== "*" ||
    month !== "*" ||
    ![minute, hour, weekday].every((field) => weeklyCronField.test(field!))
  )
    return false
  const start = new Date(after).getTime()
  const until = start + Math.max(38 * 86_400_000, 2 * bounds.maxGapMs)
  const occurrences = CronExpressionParser.parse(
    normalizeScheduleCron(expression),
    { currentDate: new Date(start), tz: "UTC" }
  )
  let previous = occurrences.next().getTime()
  if (previous - start > bounds.maxGapMs) return false
  while (previous < until) {
    const next = occurrences.next().getTime()
    const gap = next - previous
    if (gap < bounds.minGapMs || gap > bounds.maxGapMs) return false
    previous = next
  }
  return true
}

export const scheduleInputSchema = z.object({
  actions: z.array(scheduleActionSchema).min(1).max(32),
  // Keeps running a target's later actions after one fails. Optional here
  // because people may leave it out, and a Relay's saved schedules from
  // before it have none.
  continueOnFailure: z.boolean().optional(),
  cron: z.string().trim().min(1).max(120),
  enabled: z.boolean().default(true),
  name: z.string().trim().min(1).max(120),
  targets: z.array(scheduleTargetSchema).min(1).max(2_000),
})

export const scheduleDefinitionSchema = scheduleInputSchema
  .safeExtend({
    id: z.uuid(),
    revision: z.number().int().positive(),
  })
  .strict()
  .superRefine((schedule, context) => {
    if (!validateScheduleCron(schedule.cron)) {
      context.addIssue({
        code: "custom",
        message: "Cron expression is invalid",
        path: ["cron"],
      })
    }
    const actionIds = new Set(schedule.actions.map((action) => action.id))
    if (actionIds.size !== schedule.actions.length) {
      context.addIssue({
        code: "custom",
        message: "Action IDs must be unique",
        path: ["actions"],
      })
    }
    const targetIds = new Set(
      schedule.targets.map(
        (target) => `${target.relayId}:${target.kind}:${target.id}`
      )
    )
    if (targetIds.size !== schedule.targets.length) {
      context.addIssue({
        code: "custom",
        message: "Targets must be unique",
        path: ["targets"],
      })
    }
    for (const [actionIndex, action] of schedule.actions.entries()) {
      if (action.type === "console_command") {
        const appTargets = schedule.targets.filter(
          (target) =>
            target.kind === "app" &&
            scheduleActionAppliesToTarget(action, target)
        )
        const appKeys = new Set(appTargets.map(scheduleTargetKey))
        for (const target of appTargets) {
          if (!action.services?.[scheduleTargetKey(target)]) {
            context.addIssue({
              code: "custom",
              message: `Choose the service of ${target.name} that runs the command`,
              path: ["actions", actionIndex, "services"],
            })
          }
        }
        for (const key of Object.keys(action.services ?? {})) {
          if (!appKeys.has(key)) {
            context.addIssue({
              code: "custom",
              message: "Command services must name the App targets it runs on",
              path: ["actions", actionIndex, "services"],
            })
          }
        }
      }
      if (action.type === "wait") continue
      if (action.targetKeys === undefined) continue
      const seenTargetKeys = new Set<string>()
      for (const targetKey of action.targetKeys) {
        if (seenTargetKeys.has(targetKey)) {
          context.addIssue({
            code: "custom",
            message: "Action target overrides must be unique",
            path: ["actions", actionIndex, "targetKeys"],
          })
        }
        seenTargetKeys.add(targetKey)
        if (!targetIds.has(targetKey)) {
          context.addIssue({
            code: "custom",
            message: "Action target overrides must reference selected targets",
            path: ["actions", actionIndex, "targetKeys"],
          })
        }
      }
    }
  })

export type ScheduleDefinition = z.infer<typeof scheduleDefinitionSchema>

// A full backup to a bucket carries nothing of the bucket: its keys stay
// with Hearth, which the Relay asks to take the backup when it is due
// (`scheduledBucketBackupRequestSchema`).
export const relayScheduleS3DestinationSchema = z
  .object({ kind: z.literal("s3") })
  .strict()

// One target's scheduled backup, as Hearth admitted it when it last sent
// the schedule: where it goes, or, when Hearth would refuse it as it would
// a manual one, why not, in which case the Relay doesn't run it.
const relayScheduleBackupExecutionSchema = z
  .object({
    destination: z
      .discriminatedUnion("kind", [
        backupLocalDestinationSchema,
        backupResticDestinationSchema,
        relayScheduleS3DestinationSchema,
      ])
      .nullable(),
    /** The most it may write, from the target's size ceilings. */
    maxBytes: z.number().int().positive().nullable().optional(),
    mode: backupModeSchema,
    /** Why it may not run; null when it may. */
    refusal: z.string().min(1).max(300).nullable().optional(),
    /** An incremental backup's repository, which catalogs it. */
    repositoryId: z.uuid().nullable().optional(),
    /**
     * The App targets of the step whose backups take this volume: a volume
     * several of them use is one execution, backed up once. A volume the
     * step also names as a target of its own is that same execution.
     */
    appIds: z.array(z.string().min(1).max(120)).min(1).max(2_000).optional(),
    targetId: z.string().min(1).max(120),
    // `app` is no longer sent. A Relay reads back the schedules it stored,
    // and one from when an App's folder was an execution still names it.
    targetKind: z.enum(["instance", "database", "relay", "app", "volume"]),
  })
  .strict()

/**
 * As many backups as one scheduled run of Apps takes together, and as many
 * Apps as it takes them for: each backup names every one of them.
 */
export const SCHEDULED_APP_BACKUP_GROUP_MAX = 64

/**
 * What one App's scheduled backup runs with: each volume
 * it uses, and the same of every App of the step that shares a volume with
 * it, however far that reaches. They are backed up together, each once, so
 * a shared volume is one backup whichever of its Apps asks first.
 */
export function scheduledAppBackupGroup<
  Execution extends {
    appIds?: ReadonlyArray<string> | undefined
    targetId: string
    targetKind: string
  },
>(
  executions: ReadonlyArray<Execution>,
  appId: string
): { apps: Array<string>; executions: Array<Execution> } {
  const apps = new Set([appId])
  const taken = (execution: Execution) =>
    execution.targetKind === "volume" &&
    (execution.appIds?.some((id) => apps.has(id)) ?? false)
  for (let grown = true; grown;) {
    grown = false
    for (const execution of executions) {
      if (!taken(execution)) continue
      for (const id of execution.appIds ?? []) {
        if (apps.has(id)) continue
        apps.add(id)
        grown = true
      }
    }
  }
  return {
    apps: [...apps].sort(),
    executions: executions.filter(taken),
  }
}

export const relayScheduleBackupActionSchema = scheduleBackupActionSchema
  .safeExtend({
    executions: z
      .array(relayScheduleBackupExecutionSchema)
      .max(2_000)
      .default([]),
  })
  .strict()

export const relayScheduleActionSchema = z.discriminatedUnion("type", [
  scheduleConsoleCommandActionSchema,
  relayScheduleBackupActionSchema,
  schedulePowerActionSchema,
  scheduleWaitActionSchema,
])

export type RelayScheduleAction = z.infer<typeof relayScheduleActionSchema>

export const relayScheduleProjectionSchema = scheduleDefinitionSchema
  .safeExtend({
    targets: z
      .array(
        scheduleTargetSchema.extend({
          kind: scheduleTargetKindSchema.exclude(["node", "all"]),
        })
      )
      .min(1)
      .max(2000),
    actions: z.array(relayScheduleActionSchema).min(1).max(32),
    /**
     * Which version of what Hearth sends for this schedule and Relay: it
     * rises with every send and every change to what decides it, such as a
     * destination being disabled, without the schedule's revision changing.
     * A Relay keeps the newest and turns away older ones arriving late.
     */
    generation: z.number().int().nonnegative().optional(),
  })
  .strict()

export type RelayScheduleProjection = z.infer<
  typeof relayScheduleProjectionSchema
>

export const scheduleAttemptStatusSchema = z.enum([
  "succeeded",
  "failed",
  "skipped_unsupported",
  "skipped_missing",
  "skipped_policy",
  "interrupted",
  "not_run",
  // A command Kiln lost track of after it may have started. It is never run
  // again on its own.
  "unknown",
])

/**
 * How a command run in a container went: its exit code, null when Kiln lost
 * track of it, and the end of what it printed.
 */
export const scheduleCommandResultSchema = z
  .object({
    exitCode: z.number().int().nullable(),
    output: z.string().max(4_096),
    truncated: z.boolean(),
  })
  .strict()

export type ScheduleCommandResult = z.infer<typeof scheduleCommandResultSchema>

export const scheduleTargetRunStatusSchema = z.enum([
  "succeeded",
  "noop",
  "failed",
  "interrupted",
  "skipped_overlap",
])

export const scheduleRunStatusSchema = z.enum([
  "running",
  "succeeded",
  "partial",
  "failed",
  "noop",
  "interrupted",
  "missed",
])

export const scheduleActionAttemptSchema = z
  .object({
    actionId: z.uuid(),
    actionType: scheduleActionTypeSchema,
    error: z.string().max(2_000).nullable(),
    finishedAt: z.number().int().nonnegative(),
    id: z.string().min(1).max(128),
    // Commands run in an App's or database's container.
    result: scheduleCommandResultSchema.optional(),
    startedAt: z.number().int().nonnegative(),
    status: scheduleAttemptStatusSchema,
  })
  .strict()

export type ScheduleActionAttempt = z.infer<typeof scheduleActionAttemptSchema>

export const scheduleTargetRunSchema = z
  .object({
    attempts: z.array(scheduleActionAttemptSchema).max(32),
    error: z.string().max(2_000).nullable(),
    finishedAt: z.number().int().nonnegative(),
    id: z.string().min(1).max(128),
    startedAt: z.number().int().nonnegative(),
    status: scheduleTargetRunStatusSchema,
    target: scheduleTargetSchema,
  })
  .strict()

export const scheduleRunSchema = z
  .object({
    finishedAt: z.number().int().nonnegative(),
    id: z.string().min(1).max(128),
    revision: z.number().int().positive(),
    scheduleId: z.uuid(),
    scheduledAt: z.number().int().nonnegative(),
    sequenceAttempts: z.array(scheduleActionAttemptSchema).max(32).default([]),
    startedAt: z.number().int().nonnegative(),
    status: scheduleRunStatusSchema,
    targetRuns: z.array(scheduleTargetRunSchema).max(2_000),
  })
  .strict()

export type ScheduleRun = z.infer<typeof scheduleRunSchema>

export const relayScheduleDeploymentSchema = z
  .object({
    /** The generation the Relay now holds, which may be newer than sent. */
    acknowledgedGeneration: z.number().int().nonnegative().optional(),
    acknowledgedRevision: z.number().int().positive(),
    nextRunAt: z.number().int().nonnegative().nullable(),
    scheduleId: z.uuid(),
  })
  .strict()

export type RelayScheduleDeployment = z.infer<
  typeof relayScheduleDeploymentSchema
>

export const relayScheduleOverviewSchema = z
  .object({
    deployments: z.array(relayScheduleDeploymentSchema),
    runs: z.array(scheduleRunSchema),
  })
  .strict()

/** Enough to find who was told of them, as most hear of several. */
const scheduleFailureSteps = 50

/**
 * How a schedule fails, from its newest run that says: enough to tell someone,
 * and small however much its commands printed.
 */
export const scheduleFailureSchema = z.strictObject({
  error: z.string().max(280).nullable(),
  /** When the first of the failures in a row it ends finished. */
  failingSince: z.number().int().nonnegative(),
  finishedAt: z.number().int().nonnegative(),
  revision: z.number().int().positive(),
  /** The first target it failed on, if it was on any, and how many it was. */
  target: z.string().max(120).nullable(),
  targets: z.number().int().nonnegative(),
  /**
   * The backups and deployments that failed, or the first of them, when
   * nothing else did: those have alerts of their own. Null when something else
   * did too.
   */
  steps: z
    .array(
      z.strictObject({
        action: z.enum(["backup", "deploy"]),
        id: z.string(),
        kind: scheduleTargetKindSchema,
        relayId: z.string(),
      })
    )
    .max(scheduleFailureSteps)
    .nullable(),
})

export type ScheduleFailure = z.infer<typeof scheduleFailureSchema>

/** How each schedule a Relay runs does, of those with a run that says. */
export const relayScheduleOutcomesSchema = z.strictObject({
  outcomes: z.array(
    z.strictObject({
      failure: scheduleFailureSchema.nullable(),
      scheduleId: z.uuid(),
    })
  ),
})

const attemptFailed = ({ status }: ScheduleActionAttempt) =>
  status === "failed" ||
  status === "interrupted" ||
  status === "skipped_missing" ||
  status === "unknown"

/** What there is to tell of a run that failed, wholly or in part. */
export function scheduleFailure(
  run: ScheduleRun,
  failingSince: number
): ScheduleFailure {
  const targets = run.targetRuns.filter(
    ({ status }) => status === "failed" || status === "interrupted"
  )
  const [first] = targets
  const error =
    first?.error ??
    first?.attempts.find(attemptFailed)?.error ??
    run.sequenceAttempts.find(attemptFailed)?.error ??
    (run.status === "interrupted"
      ? "It was interrupted before it finished"
      : null)
  const steps: Array<NonNullable<ScheduleFailure["steps"]>[number]> = []
  let explained = !run.sequenceAttempts.some(attemptFailed)
  for (const { attempts, target } of targets) {
    const failed = attempts.filter(attemptFailed)
    explained &&= failed.length > 0
    for (const { actionType: action } of failed) {
      if (action !== "backup" && action !== "deploy") {
        explained = false
        break
      }
      const { id, kind, relayId } = target
      if (steps.length < scheduleFailureSteps)
        steps.push({ action, id, kind, relayId })
    }
  }
  return {
    error: error?.split("\n")[0]?.trim().slice(0, 280) || null,
    failingSince,
    finishedAt: run.finishedAt,
    revision: run.revision,
    steps: explained && steps.length ? steps : null,
    target: first?.target.name ?? null,
    targets: targets.length,
  }
}

export function scheduleStableId(...parts: ReadonlyArray<string | number>) {
  const value = parts.map(String).join("\u001f")
  return [0x811c9dc5, 0x9e3779b9, 0x85ebca6b, 0xc2b2ae35]
    .map((seed) => {
      let hash = seed >>> 0
      for (let index = 0; index < value.length; index += 1) {
        hash ^= value.charCodeAt(index)
        hash = Math.imul(hash, 0x01000193) >>> 0
      }
      return hash.toString(16).padStart(8, "0")
    })
    .join("")
}

export function scheduleDeterministicUuid(
  ...parts: ReadonlyArray<string | number>
) {
  const hash = scheduleStableId(...parts).split("")
  hash[12] = "5"
  hash[16] = ((Number.parseInt(hash[16] ?? "0", 16) & 0x3) | 0x8).toString(16)
  const value = hash.join("")
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`
}

/** The backup one run of a schedule's step takes of one thing. */
export function scheduledBackupId(input: {
  actionId: string
  scheduledAt: number
  scheduleId: string
  targetId: string
  targetKind: string
}) {
  return scheduleDeterministicUuid(
    "schedule-backup",
    input.scheduleId,
    input.scheduledAt,
    input.targetKind,
    input.targetId,
    input.actionId
  )
}

/** The task that makes a scheduled backup. */
export function scheduledBackupTaskId(backupId: string) {
  return scheduleDeterministicUuid("task", backupId)
}

/** A scheduled backup's one copy. */
export function scheduledBackupArtifactId(backupId: string) {
  return scheduleDeterministicUuid("artifact", backupId)
}

/**
 * A Relay asking Hearth to take the full backups one run of a step sends to
 * a bucket: Hearth holds the bucket's keys, so it catalogs each and sends
 * its task as it sends a manual backup's. The Relay says which step of
 * which schedule is due and what of it; where they go, and whether they
 * may, Hearth reads from its own schedule.
 */
export const scheduledBucketBackupRequestSchema = z
  .object({
    actionId: scheduleActionIdSchema,
    /**
     * When the step was due, by the Relay's clock. The same backup already
     * waiting, or started since, is answered in place of a new one.
     */
    dueAt: z.number().int().nonnegative(),
    members: z
      .array(
        z
          .object({
            targetId: z.string().min(1).max(120),
            targetKind: z.enum(["instance", "database", "relay", "volume"]),
          })
          .strict()
      )
      .min(1)
      .max(SCHEDULED_APP_BACKUP_GROUP_MAX),
    /**
     * The revision of the schedule the run was started with. A run is
     * planned whole when it starts, so one whose schedule was saved since is
     * refused rather than taken by settings it wasn't planned under.
     */
    revision: z.number().int().positive(),
    // A time a `Date` holds, which names the backup.
    scheduledAt: z.number().int().nonnegative().max(8_640_000_000_000_000),
    scheduleId: z.uuid(),
    /** One it was given to share can't stand for the step's: share none. */
    shareNone: z.literal(true).optional(),
    /**
     * Asked together, as one batch: volumes, and what stops with them.
     * Hearth names the batch.
     */
    together: z.literal(true).optional(),
  })
  .strict()

export type ScheduledBucketBackupRequest = z.infer<
  typeof scheduledBucketBackupRequestSchema
>

/**
 * Hearth's answer: it took them all, each by the IDs Hearth gave it, whose
 * task the Relay then waits for; or none, and why.
 */
export const scheduledBucketBackupReplySchema = z.discriminatedUnion("taken", [
  z
    .object({
      backups: z
        .array(
          z
            .object({
              backupId: z.uuid(),
              /** Something else asked for it, and it serves this step too. */
              shared: z.boolean(),
              targetId: z.string().min(1).max(120),
              targetKind: z.enum(["instance", "database", "relay", "volume"]),
              taskId: z.uuid(),
            })
            .strict()
        )
        .max(SCHEDULED_APP_BACKUP_GROUP_MAX),
      taken: z.literal(true),
    })
    .strict(),
  z
    .object({ reason: z.string().min(1).max(300), taken: z.literal(false) })
    .strict(),
])

export type ScheduledBucketBackupReply = z.infer<
  typeof scheduledBucketBackupReplySchema
>

export function resolveScheduleBackupName(
  template: string,
  context: {
    backupId: string
    instanceId: string
    runId: string
    scheduleId: string
    scheduleName: string
    timestamp: number
  }
) {
  const isoTimestamp = new Date(context.timestamp).toISOString()
  const timestamp = `${isoTimestamp.slice(0, 10).replaceAll("-", ".")}-${isoTimestamp.slice(11, 19).replaceAll(":", ".")}Z`
  const tags: Record<string, string> = {
    "<backup_id>": context.backupId,
    "<instance_id>": context.instanceId,
    "<run_id>": context.runId,
    "<schedule>": context.scheduleName,
    "<schedule_id>": context.scheduleId,
    "<timestamp>": timestamp,
  }
  const resolved = template.replaceAll(
    /<(?:backup_id|instance_id|run_id|schedule|schedule_id|timestamp)>/gu,
    (tag) => tags[tag] ?? tag
  )
  return resolved.slice(0, 120)
}

export function scheduleActionSupportsTarget(
  action: {
    action?: "kill" | "restart" | "start" | "stop"
    mode?: string
    type: ScheduleActionType
  },
  target: Pick<ScheduleTarget, "kind">
): boolean {
  if (target.kind === "all")
    return action.type === "check_updates" || action.type === "wait"
  if (action.type === "deploy")
    return (
      target.kind === "instance" ||
      target.kind === "app" ||
      target.kind === "database"
    )
  if (action.type === "security_scan") {
    if (action.mode === "database") return target.kind === "relay"
    if (action.mode === "inventory")
      return target.kind === "relay" || target.kind === "node"
    return target.kind !== "volume"
  }
  if (target.kind === "node") return action.type === "docker_cleanup"
  if (action.type === "docker_cleanup") return false
  if (action.type === "check_updates") return target.kind !== "volume"
  if (action.type === "sync") return target.kind === "relay"
  if (action.type === "run_schedule") return target.kind === "relay"
  if (action.type === "update_kiln") return target.kind === "relay"
  if (action.type === "wait") return true
  // A game server's goes to its console; a database's runs in its
  // container's shell, and an App's in one of its services'. Kiln and a
  // volume are only backed up.
  if (action.type === "console_command" || action.type === "power") {
    return target.kind !== "relay" && target.kind !== "volume"
  }
  return true
}

export function scheduleTargetKey(
  target: Pick<ScheduleTarget, "id" | "kind" | "relayId">
) {
  return `${target.relayId}:${target.kind}:${target.id}`
}

/**
 * A step once the targets whose keys `removed` matches are gone: one that
 * named some of them names the rest, and one that named only them keeps an
 * empty list rather than running on every target. A command forgets the
 * services it ran in on them.
 */
export function scheduleActionWithoutTargets(
  action: ScheduleAction,
  removed: (key: string) => boolean
): ScheduleAction {
  const scoped =
    action.type === "wait" || action.targetKeys === undefined
      ? action
      : {
          ...action,
          targetKeys: action.targetKeys.filter((key) => !removed(key)),
        }
  if (scoped.type !== "console_command" || !scoped.services) return scoped
  const services = Object.fromEntries(
    Object.entries(scoped.services).filter(([key]) => !removed(key))
  )
  const { services: _all, ...rest } = scoped
  return Object.keys(services).length > 0 ? { ...rest, services } : rest
}

/**
 * Whether a step runs on a target only when Hearth checked it there: its
 * `targetKeys` names the target and it carries `authorizedTargets`.
 * Commands and kills reach databases and Apps now, but stored steps were
 * saved, and authorized, when they skipped them, even ones whose
 * `targetKeys` named a database, so they still skip them. A step reaches a
 * database or App only once someone names it and Hearth saves it,
 * authorizing it then.
 */
export function scheduleActionNeedsNamedTarget(
  action: {
    action?: "kill" | "restart" | "start" | "stop"
    type: ScheduleActionType
  },
  target: Pick<ScheduleTarget, "kind">
): boolean {
  return (
    (target.kind === "database" || target.kind === "app") &&
    (action.type === "console_command" ||
      (action.type === "power" && action.action === "kill"))
  )
}

export function scheduleActionAppliesToTarget(
  action: {
    authorizedTargets?: 2
    mode?: string
    targetKeys?: ReadonlyArray<string>
    action?: "kill" | "restart" | "start" | "stop"
    type: ScheduleActionType
  },
  target: ScheduleTarget
) {
  if (action.type === "wait") return true
  if (!scheduleActionSupportsTarget(action, target)) return false
  if (scheduleActionNeedsNamedTarget(action, target)) {
    return (
      action.authorizedTargets === 2 &&
      action.targetKeys?.includes(scheduleTargetKey(target)) === true
    )
  }
  return (
    action.targetKeys === undefined ||
    action.targetKeys.includes(scheduleTargetKey(target))
  )
}

/**
 * Marks the command and power steps Hearth is saving as checked, before it
 * authorizes them, so the check covers every target they reach.
 */
export function scheduleActionsForSave<
  Action extends { readonly type: ScheduleActionType },
>(actions: ReadonlyArray<Action>): Array<Action> {
  return actions.map((action) =>
    action.type === "console_command" || action.type === "power"
      ? { ...action, authorizedTargets: 2 as const }
      : action
  )
}
