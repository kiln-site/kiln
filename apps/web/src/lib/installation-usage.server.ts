import {
  DEFAULT_KILN_GIT_REPO,
  kilnGitRepositorySlug,
} from "@workspace/contracts"
import { otlpTarget } from "@workspace/telemetry"
import { Clock, Effect, Fiber, Metric, Option } from "effect"

import { verifiedBrickPath } from "@/components/brick-trust"
import {
  type InstallationMilestone,
  type InstalledBrick,
  readInstallationUsageEffect,
  recordInstallationMilestonesEffect,
} from "@/effect/installation-usage"
import { promiseEffect } from "@/effect/promise"
import {
  forkAppWorker,
  reportAppError,
  telemetryDefaults,
} from "@/effect/runtime"
import { emailDeliveryConfig, kilnGitRepository } from "@/lib/environment"
import { countWorkerPass } from "@/lib/polling-worker"
import { relayConnected } from "@/lib/relay-connection"
import { startedEnvironment } from "@/lib/settings"
import { exclusive, hearthKey, partKey } from "@/operations/lanes"
import { operation, runOperation } from "@/operations/operation"
import { officialBricks } from "@/server/brick-catalogs.server"

// The shape of this installation, for Kiln's maintainers: how many of each
// thing it has, which features it uses and how far its setup got, as counts
// and yes-or-no answers. It changes slowly, so it's read a few minutes after
// Hearth starts, once Relays have connected, then every six hours; the
// exporter repeats each gauge's last value in between.
const relays = Metric.gauge("hearth.installation.relays", {
  description: "Relays this installation has, by whether Hearth is connected",
  attributes: { unit: "{relay}" },
})
const instances = Metric.gauge("hearth.installation.instances", {
  description: "Game servers, Apps, databases and tunnels, by kind",
  attributes: { unit: "{instance}" },
})
const users = Metric.gauge("hearth.installation.users", {
  description: "People with an account",
  attributes: { unit: "{user}" },
})
const usersWithSession = Metric.gauge(
  "hearth.installation.users.with_session",
  {
    description:
      "People with a session used in the last 30 days; signing out ends one",
    attributes: { unit: "{user}" },
  }
)
const feature = Metric.gauge("hearth.installation.feature", {
  description: "Whether the installation uses a feature: 1 or 0, by feature",
})
const bricks = Metric.gauge("hearth.installation.bricks", {
  description:
    "Game servers, Apps and databases by the Brick they came from: one of Kiln's own catalog by its ID, else custom",
  attributes: { unit: "{instance}" },
})
const milestone = Metric.gauge("hearth.installation.milestone", {
  description:
    "Whether the installation's setup has ever reached a step: 1 or 0, by milestone",
})
const ageDays = Metric.gauge("hearth.installation.age_days", {
  description: "Days since Hearth first started on this database",
  attributes: { unit: "d" },
})

const firstPassDelay = "3 minutes"
const passInterval = "6 hours"
// Kiln's catalog has a few dozen Bricks; any beyond the most used are
// counted together, so the series stay few.
const namedBricks = 25

// What a game server, App or database came from, when it isn't a Brick of
// Kiln's catalog by name: one that isn't Kiln's, one of Kiln's beyond the
// most used or no longer in its catalog, or one Hearth has no record of.
const customBrick = "custom"
const otherBrick = "other"
const unknownBrick = "unknown"

declare global {
  var kilnInstallationUsageWorker: Fiber.Fiber<void> | undefined
  // The Brick series the last pass recorded, so one no longer in use reads 0
  // rather than its last count.
  var kilnInstallationUsageBricks: ReadonlySet<string> | undefined
}

// Kiln's catalog is the distribution's repository's. One an operator points
// Hearth at with KILN_GIT_REPO isn't Kiln's, so its Bricks are all custom.
const usesKilnsCatalog = () => kilnGitRepository() === DEFAULT_KILN_GIT_REPO

/**
 * Names each instance's Brick by its ID only when it's one of Kiln's own
 * catalog, so nothing a person named is exported, and keeps the most used.
 */
function brickCounts(
  installed: ReadonlyArray<InstalledBrick>,
  official: ReadonlyMap<string, string>
): Map<string, { kind: string; brick: string; count: number }> {
  const repository = kilnGitRepositorySlug(kilnGitRepository())
  const kilnsOwn = usesKilnsCatalog()
  const officialIds = new Set(official.values())
  const label = (brick: InstalledBrick) => {
    if (!kilnsOwn) return customBrick
    // Where its recipe came from decides, as it decides a Brick is
    // verified; a game server's Relay reports only its ID.
    if (brick.source !== null) {
      const path = verifiedBrickPath(brick.source, repository)
      if (path === null) return customBrick
      return official.get(path) ?? otherBrick
    }
    if (brick.id === null) return unknownBrick
    return officialIds.has(brick.id) ? brick.id : customBrick
  }
  const counted = new Map<
    string,
    { kind: string; brick: string; count: number }
  >()
  const add = (kind: string, brick: string, count: number) => {
    const key = `${kind}\u0000${brick}`
    const entry = counted.get(key)
    if (entry) entry.count += count
    else counted.set(key, { kind, brick, count })
  }
  for (const brick of installed) add(brick.kind, label(brick), brick.count)
  const named = [...counted.values()]
    .filter(({ brick }) => officialIds.has(brick))
    .sort((a, b) => b.count - a.count)
    .slice(namedBricks)
  for (const entry of named) {
    counted.delete(`${entry.kind}\u0000${entry.brick}`)
    add(entry.kind, otherBrick, entry.count)
  }
  return counted
}

// Keeps every milestone ever reached, so one stays reached once the thing
// that showed it is gone.
const recordMilestones = operation<
  Readonly<Record<InstallationMilestone, boolean>>
>()({
  name: "installation.milestones.record",
  doing: "Recording the installation's setup milestones",
  locks: () => [exclusive(partKey(hearthKey, "milestones"))],
  run: ({ input }) => recordInstallationMilestonesEffect(input),
})

const recordUsage = Effect.gen(function* () {
  const usage = yield* readInstallationUsageEffect()
  const milestones = yield* runOperation(recordMilestones, usage.milestones, {
    user: null,
  })
  // Kiln's catalog is only needed to name what instances came from; with
  // none, or another repository's catalog, nothing is loaded for it.
  const official =
    usage.bricks.length === 0 || !usesKilnsCatalog()
      ? new Map<string, string>()
      : yield* promiseEffect(officialBricks)
  const now = yield* Clock.currentTimeMillis
  const connected = usage.relays.filter(relayConnected).length
  const updates = [
    Metric.update(
      Metric.withAttributes(relays, { state: "connected" }),
      connected
    ),
    Metric.update(
      Metric.withAttributes(relays, { state: "disconnected" }),
      usage.relays.length - connected
    ),
    ...Object.entries(usage.instances).map(([kind, count]) =>
      Metric.update(Metric.withAttributes(instances, { kind }), count)
    ),
    Metric.update(users, usage.users),
    Metric.update(usersWithSession, usage.usersWithSession),
    ...Object.entries({
      ...usage.features,
      email_delivery: emailDeliveryConfig() !== null,
    }).map(([name, used]) =>
      Metric.update(
        Metric.withAttributes(feature, { feature: name }),
        used ? 1 : 0
      )
    ),
    ...Object.entries(milestones).map(([name, reached]) =>
      Metric.update(
        Metric.withAttributes(milestone, { milestone: name }),
        reached ? 1 : 0
      )
    ),
    ...(usage.installedAt === null
      ? []
      : [
          Metric.update(
            ageDays,
            Math.max(0, Math.floor((now - usage.installedAt) / 86_400_000))
          ),
        ]),
  ]
  // Without Kiln's catalog no Brick can be told apart from a custom one, so
  // the Brick series keep their last counts until it loads.
  if (official !== null) {
    const counted = brickCounts(usage.bricks, official)
    for (const key of globalThis.kilnInstallationUsageBricks ?? []) {
      if (counted.has(key)) continue
      const [kind = "", brick = ""] = key.split("\u0000")
      updates.push(
        Metric.update(Metric.withAttributes(bricks, { kind, brick }), 0)
      )
    }
    for (const { kind, brick, count } of counted.values()) {
      updates.push(
        Metric.update(Metric.withAttributes(bricks, { kind, brick }), count)
      )
    }
    globalThis.kilnInstallationUsageBricks = new Set(counted.keys())
  }
  yield* Effect.all(updates, { discard: true })
})

const usagePass = recordUsage.pipe(
  Effect.withSpan("Installation.usage"),
  Effect.andThen(countWorkerPass("Installation.usage", "worked")),
  Effect.catch((cause) =>
    Effect.sync(() => {
      reportAppError(cause, { operation: "Installation.usage" })
    }).pipe(Effect.andThen(countWorkerPass("Installation.usage", "failed")))
  )
)

/**
 * Records the installation's usage gauges a few minutes after Hearth starts,
 * then every six hours. They're only of use exported, so Hearth reads
 * nothing for them unless metrics are: an installation that opted out of
 * telemetry, or never turned metrics on, doesn't run the pass at all.
 */
export function startInstallationUsage() {
  globalThis.kilnInstallationUsageWorker ??= forkAppWorker(
    otlpTarget("metrics", telemetryDefaults, startedEnvironment()).pipe(
      Effect.flatMap((target) =>
        Option.isNone(target)
          ? Effect.void
          : Effect.sleep(firstPassDelay).pipe(
              Effect.andThen(
                usagePass.pipe(
                  Effect.andThen(Effect.sleep(passInterval)),
                  Effect.forever
                )
              )
            )
      )
    )
  )
}

/** Runtime disposal does not interrupt forked workers, so stop it first. */
export function stopInstallationUsage(): Promise<void> {
  const worker = globalThis.kilnInstallationUsageWorker
  globalThis.kilnInstallationUsageWorker = undefined
  return worker ? Effect.runPromise(Fiber.interrupt(worker)) : Promise.resolve()
}

// In development, a reloaded module starts a worker running its new code.
if (import.meta.hot) import.meta.hot.dispose(() => stopInstallationUsage())
