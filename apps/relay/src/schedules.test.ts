import { randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setImmediate as yieldToEventLoop } from "node:timers/promises"

import { SqliteClient } from "@effect/sql-sqlite-node"
import { Effect, Fiber, ManagedRuntime } from "effect"
import { SqlClient } from "effect/sql"
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test"

import type { BackupTaskInput, RelayBackupTask } from "@workspace/contracts"
import {
  type RelayScheduleProjection,
  type ScheduledBucketBackupRequest,
} from "@workspace/contracts/schedules"

import { makeRelayStateLayer, RelayStateStore } from "./effect/state.js"

import {
  askHearthForBucketBackups,
  ScheduleManager,
  type ScheduleManagerOptions,
} from "./schedules.js"

const directories: Array<string> = []
const managers: Array<ScheduleManager> = []
const runtimes: Array<
  ReturnType<typeof ManagedRuntime.make<RelayStateStore, unknown>>
> = []
const minuteMs = 60_000

beforeEach(() => {
  // Only virtual time is faked; immediates and file I/O stay real so the
  // Effect scheduler and schedule persistence keep running.
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
  vi.setSystemTime(new Date("2026-01-15T12:00:30.000Z"))
})

afterEach(async () => {
  for (const manager of managers.splice(0)) manager.close()
  vi.useRealTimers()
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()))
  await Promise.all(
    directories
      .splice(0)
      .map((directory) =>
        rm(directory, { force: true, maxRetries: 5, recursive: true })
      )
  )
})

/**
 * Advances virtual time in `stepMs` increments until `assertion` passes,
 * giving real file I/O a chance to finish between steps. It gives up only to
 * say what never came true, in place of the test's own timeout: a busy box
 * takes many times as long over the same file writes.
 */
async function advanceUntil(assertion: () => void | Promise<void>, stepMs = 0) {
  const startedAt = performance.now()
  while (true) {
    try {
      await assertion()
      return
    } catch (error) {
      if (performance.now() - startedAt > 45_000) throw error
    }
    await vi.advanceTimersByTimeAsync(stepMs)
    await yieldToEventLoop()
  }
}

async function manager(
  overrides: Partial<{
    takeBackups: ScheduleManagerOptions["takeBackups"]
    listAppIds: ScheduleManagerOptions["listAppIds"]
    findInstance: (instanceId: string) => Promise<object | null>
    findVolume: ScheduleManagerOptions["findVolume"]
    getBackup: ScheduleManagerOptions["getBackup"]
    takeBucketBackups: ScheduleManagerOptions["takeBucketBackups"]
    sendConsoleCommand: (instanceId: string, command: string) => Promise<void>
    listDatabaseIds: ScheduleManagerOptions["listDatabaseIds"]
    runContainerCommand: ScheduleManagerOptions["runContainerCommand"]
    runPower: ScheduleManagerOptions["runPower"]
  }> = {}
) {
  const directory = await mkdtemp(join(tmpdir(), "kiln-schedules-"))
  directories.push(directory)
  // The Relay's own queue, which nothing works through but the test.
  let queue: {
    run: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>
    store: RelayStateStore["Service"]
  }
  const options: Omit<ScheduleManagerOptions, "state"> = {
    takeBackups:
      overrides.takeBackups ??
      ((inputs, dueAt) =>
        queue.run(queue.store.takeScheduledBackups(inputs, dueAt, Date.now()))),
    findInstance: overrides.findInstance ?? (async () => null),
    findVolume: overrides.findVolume ?? (async () => null),
    getBackup:
      overrides.getBackup ??
      ((taskId) => queue.run(queue.store.getBackupTask(taskId))),
    listAppIds: overrides.listAppIds ?? (async () => new Set()),
    listDatabaseIds: overrides.listDatabaseIds ?? (async () => new Set()),
    platformTargetId: () => "platform",
    relayId: "relay-a",
    powerIntent: () => "0",
    isPaused: () => false,
    runContainerCommand:
      overrides.runContainerCommand ??
      (async () => {
        throw new Error("not used")
      }),
    runPower: overrides.runPower ?? (async () => undefined),
    sendConsoleCommand: overrides.sendConsoleCommand ?? (async () => undefined),
    stateDirectory: directory,
    takeBucketBackups:
      overrides.takeBucketBackups ??
      (async () => {
        throw new Error("not used")
      }),
  }
  const filename = join(directory, "relay.sqlite")
  const start = async () => {
    const runtime = ManagedRuntime.make(makeRelayStateLayer(filename))
    runtimes.push(runtime)
    const store = await runtime.runPromise(RelayStateStore)
    queue = { run: (effect) => runtime.runPromise(effect), store }
    const schedules = await ScheduleManager.make({
      ...options,
      state: store.schedules,
    })
    managers.push(schedules)
    return schedules
  }
  const schedules = await start()
  return {
    filename,
    /** Runs what the Relay's queue holds, as its one worker does. */
    queue: {
      cancel: ({ taskId }: RelayBackupTask, code?: "timed_out") =>
        queue.run(
          queue.store.cancelBackupTask(taskId, Date.now(), undefined, code)
        ),
      fail: ({ taskId }: RelayBackupTask) =>
        queue.run(
          queue.store.failBackupTask(taskId, "It went wrong", Date.now())
        ),
      finish: ({ taskId }: RelayBackupTask) =>
        queue.run(
          queue.store.completeBackupTask(taskId, { warnings: [] }, Date.now())
        ),
      next: () => queue.run(queue.store.claimNextBackupTask(Date.now())),
      /** A restart, with whatever it was doing cut short. */
      interrupt: () =>
        queue.run(queue.store.requeueInterruptedBackupTasks(Date.now())),
      put: (input: BackupTaskInput) =>
        queue.run(queue.store.enqueueBackupTask(input, Date.now())),
    },
    restart: start,
    schedules,
  }
}

const projection: RelayScheduleProjection = {
  actions: [
    {
      command: "say hello",
      id: "8ff172c1-dc22-45fa-8457-b899ca25a8f8",
      type: "console_command",
    },
  ],
  cron: "daily",
  enabled: true,
  id: "14bb1e12-fab9-45f3-8f85-ae22d2f074e5",
  name: "Daily greeting",
  revision: 1,
  targets: [
    {
      id: "server-a",
      kind: "instance",
      name: "Server A",
      relayId: "relay-a",
    },
  ],
}

const localBackup: RelayScheduleProjection["actions"][number] = {
  destination: { kind: "local" },
  executions: [
    {
      destination: { kind: "local" },
      mode: "full",
      targetId: "server-a",
      targetKind: "instance",
    },
  ],
  id: "c5a1b9d2-3e4f-4a6b-8c7d-9e0f1a2b3c4d",
  mode: "full",
  name: "Nightly",
  type: "backup",
}

async function latestRun(schedules: ScheduleManager) {
  return (await schedules.overview([projection.id])).runs[0]
}

function runNow(schedules: ScheduleManager) {
  return schedules.runNow({
    revision: projection.revision,
    scheduleId: projection.id,
  })
}

describe("Relay schedule persistence", () => {
  // The Relay requeues the backup itself, under the ID it already has.
  it("carries on after a restart with a schedule of backups alone", async () => {
    let status: "running" | "succeeded" = "running"
    const enqueued: Array<string> = []
    const task = (taskId: string) =>
      ({ status, taskId }) as unknown as RelayBackupTask
    const { restart, schedules } = await manager({
      takeBackups: async (inputs) =>
        inputs.map(({ taskId }) => {
          enqueued.push(taskId)
          return task(taskId)
        }),
      findInstance: async () => ({}),
      getBackup: async (taskId) => task(taskId),
    })
    await schedules.apply({ ...projection, actions: [localBackup] })
    await runNow(schedules)
    await advanceUntil(() => expect(enqueued).toHaveLength(1))
    schedules.close()

    const recovered = await restart()
    expect((await latestRun(recovered))?.status).toBe("running")
    const worker = Effect.runFork(recovered.run())
    try {
      await advanceUntil(() => expect(enqueued).toHaveLength(2))
      status = "succeeded"
      await advanceUntil(
        async () =>
          expect((await latestRun(recovered))?.status).toBe("succeeded"),
        1_000
      )
      expect(new Set(enqueued).size).toBe(1)
      const { runs } = await recovered.overview([projection.id])
      expect(runs).toHaveLength(1)
      expect(runs[0]?.targetRuns).toMatchObject([
        { attempts: [{ status: "succeeded" }], status: "succeeded" },
      ])
    } finally {
      await Effect.runPromise(Fiber.interrupt(worker))
    }
  })

  it("interrupts a restarted schedule with more than backups, keeping its targets, and never runs it again", async () => {
    const enqueued: Array<string> = []
    const power: Array<string> = []
    const { restart, schedules } = await manager({
      takeBackups: async (inputs) =>
        inputs.map(({ taskId }) => {
          enqueued.push(taskId)
          return { status: "running", taskId } as unknown as RelayBackupTask
        }),
      findInstance: async () => ({}),
      runPower: async (kind, id, action) => {
        power.push(`${kind}:${id}:${action}`)
      },
    })
    await schedules.apply({
      ...projection,
      actions: [
        {
          action: "stop",
          id: "0e9a7f5c-77e8-4b39-8c1a-6d5bb9c0b3a1",
          type: "power",
        },
        localBackup,
      ],
    })
    await runNow(schedules)
    await advanceUntil(() => expect(enqueued).toHaveLength(1))
    schedules.close()

    const recovered = await restart()
    const worker = Effect.runFork(recovered.run())
    try {
      await vi.advanceTimersByTimeAsync(30 * minuteMs)
      await yieldToEventLoop()
      expect(await latestRun(recovered)).toMatchObject({
        status: "interrupted",
        targetRuns: [
          {
            error: "The Relay restarted before this finished",
            status: "interrupted",
            target: { id: "server-a" },
          },
        ],
      })
      expect(power).toEqual(["instance:server-a:stop"])
      expect(enqueued).toHaveLength(1)
    } finally {
      await Effect.runPromise(Fiber.interrupt(worker))
    }
  })

  it("records an occurrence that fell due while the Relay was down as missed", async () => {
    const commands: Array<string> = []
    const { restart, schedules } = await manager({
      findInstance: async () => ({}),
      sendConsoleCommand: async (_instanceId, command) => {
        commands.push(command)
      },
    })
    const applied = await schedules.apply({ ...projection, cron: "* * * * *" })
    schedules.close()
    vi.advanceTimersByTime(2 * minuteMs)

    const recovered = await restart()
    const worker = Effect.runFork(recovered.run())
    try {
      await advanceUntil(async () =>
        expect(await latestRun(recovered)).toMatchObject({
          scheduledAt: applied.nextRunAt,
          status: "missed",
        })
      )
      expect(
        (await recovered.overview()).deployments[0]?.nextRunAt
      ).toBeGreaterThan(Date.now())
      expect(commands).toEqual([])
    } finally {
      await Effect.runPromise(Fiber.interrupt(worker))
    }
  })
})

describe("Relay schedule time zone", () => {
  it("runs schedules in UTC whatever the Relay's own time zone, including ones stored with a zone", async () => {
    const processTimeZone = process.env.TZ
    process.env.TZ = "America/New_York"
    try {
      const { filename, restart, schedules } = await manager()
      const applied = await schedules.apply(projection)
      expect(applied.nextRunAt).toBe(Date.parse("2026-01-16T00:00:00.000Z"))
      schedules.close()

      // As a Relay stored it before schedules ran in UTC: with a zone, and
      // next running at midnight in that zone.
      await Effect.runPromise(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient
          yield* sql`
            UPDATE relay_schedules
            SET definition_json = json_set(definition_json, '$.timezone', 'America/New_York'),
              next_run_at = ${Date.parse("2026-01-16T05:00:00.000Z")}
          `
          // The migrator runs what follows the newest one it recorded.
          yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id >= 39`
        }).pipe(Effect.provide(SqliteClient.layer({ filename })))
      )

      const recovered = await restart()
      expect((await recovered.overview()).deployments).toMatchObject([
        { nextRunAt: Date.parse("2026-01-16T00:00:00.000Z") },
      ])
      await expect(runNow(recovered)).resolves.toMatchObject({
        scheduleId: projection.id,
        status: "running",
      })
    } finally {
      if (processTimeZone === undefined) delete process.env.TZ
      else process.env.TZ = processTimeZone
    }
  })
})

describe("Relay schedule commands in containers", () => {
  const databaseId = "d".repeat(12)
  const databaseKey = `relay-a:database:${databaseId}`
  const databaseCommands: RelayScheduleProjection = {
    ...projection,
    actions: [
      {
        command: "./migrate",
        id: "5d8f43a2-6a0e-4d36-9c11-3b1f4f5e2a10",
        authorizedTargets: 2,
        targetKeys: [databaseKey],
        type: "console_command",
      },
      {
        command: "./vacuum",
        id: "a4c1e6b9-2f7d-4c0a-8e35-7b9d2c6f1e44",
        authorizedTargets: 2,
        targetKeys: [databaseKey],
        type: "console_command",
      },
      {
        command: "./report",
        id: "e2b7d9c4-1a3f-4e8b-9c62-5d0f7a8b3c19",
        authorizedTargets: 2,
        targetKeys: [databaseKey],
        type: "console_command",
      },
    ],
    targets: [
      {
        id: databaseId,
        kind: "database",
        name: "Main database",
        relayId: "relay-a",
      },
    ],
  }

  it("never runs a stored command or kill on a database it doesn't name", async () => {
    const consoleCommands: Array<string> = []
    const containerCommands: Array<string> = []
    const power: Array<string> = []
    const { schedules } = await manager({
      findInstance: async () => ({}),
      listDatabaseIds: async () => new Set([databaseId]),
      runContainerCommand: async (_target, command) => {
        containerCommands.push(command)
        return { exitCode: 0, output: "", truncated: false, unknown: null }
      },
      runPower: async (kind, id, action) => {
        power.push(`${kind}:${id}:${action}`)
      },
      sendConsoleCommand: async (instanceId, command) => {
        consoleCommands.push(`${instanceId}:${command}`)
      },
    })
    // No step names its targets, so each means the game server alone.
    await schedules.apply({
      ...projection,
      actions: [
        projection.actions[0]!,
        {
          action: "kill",
          id: "0e9a7f5c-77e8-4b39-8c1a-6d5bb9c0b3a1",
          type: "power",
        },
      ],
      targets: [...projection.targets, ...databaseCommands.targets],
    })

    await runNow(schedules)

    await advanceUntil(async () =>
      expect((await latestRun(schedules))?.status).toBe("succeeded")
    )
    expect(consoleCommands).toEqual(["server-a:say hello"])
    expect(power).toEqual(["instance:server-a:kill"])
    expect(containerCommands).toEqual([])
    expect((await latestRun(schedules))?.targetRuns[1]).toMatchObject({
      attempts: [{ status: "skipped_policy" }, { status: "skipped_policy" }],
      status: "noop",
      target: { kind: "database" },
    })
  })

  it("reports a command the Relay stopped during as unknown and never runs it again", async () => {
    const commands: Array<string> = []
    const { restart, schedules } = await manager({
      listDatabaseIds: async () => new Set([databaseId]),
      // The Relay stops while the second command runs, so it never answers.
      runContainerCommand: async (_target, command) => {
        commands.push(command)
        if (command === "./migrate") {
          return { exitCode: 0, output: "", truncated: false, unknown: null }
        }
        return new Promise(() => undefined)
      },
    })
    await schedules.apply({ ...databaseCommands, cron: "hourly" })
    await runNow(schedules)
    await advanceUntil(() =>
      expect(commands).toEqual(["./migrate", "./vacuum"])
    )
    schedules.close()

    const recovered = await restart()
    const run = await latestRun(recovered)
    expect(run).toMatchObject({
      status: "interrupted",
      targetRuns: [
        {
          attempts: [
            { result: { exitCode: 0 }, status: "succeeded" },
            {
              error:
                "The Relay stopped before this command finished, so it may have run",
              status: "unknown",
            },
          ],
          status: "interrupted",
        },
      ],
    })
    // The worker carries on with later occurrences, never this one again.
    const worker = Effect.runFork(recovered.run())
    try {
      await vi.advanceTimersByTimeAsync(30 * minuteMs)
      await yieldToEventLoop()
      expect(commands).toEqual(["./migrate", "./vacuum"])
      expect((await recovered.overview([projection.id])).runs).toHaveLength(1)
    } finally {
      await Effect.runPromise(Fiber.interrupt(worker))
    }
  })
})

// An App is backed up by its volumes. Apps that use the same volume are
// backed up together: asked for once for each App, the volume would be one
// backup made twice, or one App's backup said done without it.
describe("Relay scheduled App backups", () => {
  const site = "a".repeat(12)
  const uploads = "2".repeat(40)
  const local = {
    destination: { kind: "local" as const },
    mode: "full" as const,
  }
  // The backup queue: a task for each backup asked for, by its ID, done at
  // once.
  const queue = () => {
    const tasks = new Map<string, RelayBackupTask>()
    const takeBackups: ScheduleManagerOptions["takeBackups"] = async (inputs) =>
      inputs.map((input) => {
        const known = tasks.get(input.taskId)
        if (known) return known
        const task = {
          backupId: input.backupId,
          input,
          status: "succeeded",
          taskId: input.taskId,
        } as unknown as RelayBackupTask
        tasks.set(input.taskId, task)
        return task
      })
    return { takeBackups, tasks }
  }
  // Stopped is chosen so an App's files and its database agree. Dumped as
  // the App runs, the database would be of another moment than the files.
  it("takes a stopped step's database in one batch with its App's volumes", async () => {
    const database = "d".repeat(12)
    const { takeBackups, tasks } = queue()
    const { schedules } = await manager({
      takeBackups,
      listAppIds: async () => new Set([site]),
      listDatabaseIds: async () => new Set([database]),
    })
    await schedules.apply({
      ...projection,
      actions: [
        {
          consistency: "stopped",
          destination: { kind: "local" },
          executions: [
            {
              ...local,
              appIds: [site],
              targetId: uploads,
              targetKind: "volume",
            },
            { ...local, targetId: database, targetKind: "database" },
          ],
          id: "e7c3d1f4-5a6b-4c8d-9e0f-1a2b3c4d5e6f",
          mode: "full",
          name: "Nightly",
          type: "backup",
        },
      ],
      targets: [
        { id: site, kind: "app", name: "Site", relayId: "relay-a" },
        { id: database, kind: "database", name: "Site", relayId: "relay-a" },
      ],
    })

    await runNow(schedules)

    await advanceUntil(async () =>
      expect((await latestRun(schedules))?.status).toBe("succeeded")
    )
    const made = [...tasks.values()].map(({ input }) => input)
    expect(made.map((input) => input.target.kind).sort()).toEqual([
      "database",
      "volume",
    ])
    // One stopped window for the two: the dump waits for the App to stop.
    const batches = made.map((input) => ("batch" in input ? input.batch : null))
    expect(new Set(batches.map((batch) => batch?.id)).size).toBe(1)
    expect(batches.map((batch) => batch?.size)).toEqual([2, 2])
    expect(
      made.map((input) => "consistency" in input && input.consistency)
    ).toEqual(["stopped", "stopped"])
  })
})

// Two schedules due together, or one due as someone backs up the same thing.
describe("Relay scheduled backups that overlap", () => {
  const stop = {
    action: "stop",
    id: "0e9a7f5c-77e8-4b39-8c1a-6d5bb9c0b3a1",
    type: "power",
  } as const
  const other: RelayScheduleProjection = {
    ...projection,
    actions: [{ ...localBackup, id: "d7a1b9d2-3e4f-4a6b-8c7d-9e0f1a2b3c4d" }],
    id: "2b1c7e3a-64f0-4a55-9a0e-5b8f7c6d1e22",
    name: "Weekly",
  }
  // The same thing, to the same place, as a person backs it up.
  const manual = {
    artifactKind: "archive",
    backupId: "77777777-7777-4777-8777-777777777771",
    destination: { kind: "local" },
    exclude: [],
    kind: "create",
    maxBytes: null,
    mode: "full",
    reason: "manual",
    target: { id: "server-a", kind: "instance" },
    taskId: "77777777-7777-4777-8777-7777777777c1",
  } satisfies BackupTaskInput
  const run = (schedules: ScheduleManager, { id }: RelayScheduleProjection) =>
    schedules.runNow({ revision: 1, scheduleId: id })
  const targetStatus = async (
    schedules: ScheduleManager,
    { id }: RelayScheduleProjection
  ) => (await schedules.overview([id])).runs[0]?.targetRuns[0]?.status
  const nextBackup = async (
    queue: Awaited<ReturnType<typeof manager>>["queue"]
  ) => {
    let task: RelayBackupTask | null = null
    await advanceUntil(async () => {
      task ??= await queue.next()
      expect(task).not.toBeNull()
    }, 100)
    return task as unknown as RelayBackupTask
  }
  const settle = async () => {
    for (let step = 0; step < 20; step += 1) {
      await vi.advanceTimersByTimeAsync(500)
      await yieldToEventLoop()
    }
  }

  it("serve two schedules due together with one backup, and answer both", async () => {
    const { queue, schedules } = await manager({
      findInstance: async () => ({}),
    })
    const nightly = { ...projection, actions: [localBackup] }
    await schedules.apply(nightly)
    await schedules.apply(other)
    await run(schedules, nightly)
    await run(schedules, other)

    await queue.finish(await nextBackup(queue))

    await advanceUntil(async () => {
      expect(await targetStatus(schedules, nightly)).toBe("succeeded")
      expect(await targetStatus(schedules, other)).toBe("succeeded")
    }, 500)
    expect(await queue.next()).toBeNull()
  })

  // Skipping the second left out, say, the day's copy to another place
  // whenever an hourly backup ran at the time.
  it("take both, one after the other, when they differ", async () => {
    const { queue, schedules } = await manager({
      findInstance: async () => ({}),
    })
    const nightly = { ...projection, actions: [localBackup] }
    const snapshots: RelayScheduleProjection = {
      ...other,
      actions: [
        {
          ...localBackup,
          executions: [
            {
              destination: { kind: "restic", repository: { kind: "local" } },
              mode: "incremental",
              targetId: "server-a",
              targetKind: "instance",
            },
          ],
          id: other.actions[0]!.id,
          mode: "incremental",
        } as RelayScheduleProjection["actions"][number],
      ],
    }
    await schedules.apply(nightly)
    await schedules.apply(snapshots)
    await run(schedules, nightly)
    await run(schedules, snapshots)

    await queue.finish(await nextBackup(queue))
    await queue.finish(await nextBackup(queue))

    await advanceUntil(async () => {
      expect(await targetStatus(schedules, nightly)).toBe("succeeded")
      expect(await targetStatus(schedules, snapshots)).toBe("succeeded")
    }, 500)
  })

  it("share someone's own that hasn't started, and take another when that is cancelled", async () => {
    const { queue, schedules } = await manager({
      findInstance: async () => ({}),
    })
    await queue.put(manual)
    await vi.advanceTimersByTimeAsync(minuteMs)
    await schedules.apply(other)
    await run(schedules, other)
    await settle()

    const shared = await nextBackup(queue)
    expect(shared.taskId).toBe(manual.taskId)
    expect(await queue.next()).toBeNull()
    await queue.cancel(shared)

    const own = await nextBackup(queue)
    expect(own.input).toMatchObject({ reason: "scheduled" })
    await queue.finish(own)
    await advanceUntil(
      async () =>
        expect(await targetStatus(schedules, other)).toBe("succeeded"),
      500
    )
  })

  // Another would only take as long, with everything else kept waiting.
  it("fail together when the one they share runs out of time", async () => {
    const { queue, schedules } = await manager({
      findInstance: async () => ({}),
    })
    const nightly = { ...projection, actions: [localBackup] }
    await schedules.apply(nightly)
    await schedules.apply(other)
    await run(schedules, nightly)
    await run(schedules, other)
    await settle()

    await queue.cancel(await nextBackup(queue), "timed_out")

    await advanceUntil(async () => {
      expect(await targetStatus(schedules, nightly)).toBe("failed")
      expect(await targetStatus(schedules, other)).toBe("failed")
    }, 500)
    expect(await queue.next()).toBeNull()
  })

  // It may keep the snapshot it had taken before the restart.
  it("don't take one that waits again after a restart, having begun before", async () => {
    const { queue, schedules } = await manager({
      findInstance: async () => ({}),
    })
    await queue.put(manual)
    await queue.next()
    await vi.advanceTimersByTimeAsync(minuteMs)
    await queue.interrupt()
    await schedules.apply(other)
    await run(schedules, other)
    await settle()

    expect((await nextBackup(queue)).taskId).toBe(manual.taskId)
    expect((await nextBackup(queue)).input).toMatchObject({
      reason: "scheduled",
    })
  })

  // An App's files and its database agree only within one stopped window, so
  // no part of a schedule may come from another batch than the rest.
  describe("with a stopped batch", () => {
    const site = "a".repeat(12)
    const uploads = "2".repeat(40)
    const database = "d".repeat(12)
    const local = {
      destination: { kind: "local" as const },
      mode: "full" as const,
    }
    const stopped = (
      id: string,
      actionId: string
    ): RelayScheduleProjection => ({
      ...projection,
      actions: [
        {
          consistency: "stopped",
          destination: { kind: "local" },
          executions: [
            {
              ...local,
              appIds: [site],
              targetId: uploads,
              targetKind: "volume",
            },
            { ...local, targetId: database, targetKind: "database" },
          ],
          id: actionId,
          mode: "full",
          name: "Stopped",
          type: "backup",
        },
      ],
      id,
      targets: [
        { id: site, kind: "app", name: "Site", relayId: "relay-a" },
        { id: database, kind: "database", name: "Site", relayId: "relay-a" },
      ],
    })
    const nightly = stopped(projection.id, localBackup.id)
    const weekly = stopped(other.id, other.actions[0]!.id)
    // Both due together, the second sharing the first's batch.
    const bothRunning = async () => {
      const relay = await manager({
        findInstance: async () => ({}),
        listAppIds: async () => new Set([site]),
        listDatabaseIds: async () => new Set([database]),
      })
      for (const schedule of [nightly, weekly]) {
        await relay.schedules.apply(schedule)
        await run(relay.schedules, schedule)
        await settle()
      }
      return relay
    }

    it("take one of their own whole when part of the one they share is cancelled", async () => {
      const { queue, schedules } = await bothRunning()
      const batch = async () => {
        const tasks = [await nextBackup(queue), await nextBackup(queue)]
        const of = (kind: string) =>
          tasks.find(({ input }) => input.target.kind === kind)!
        return { database: of("database"), files: of("volume") }
      }

      const shared = await batch()
      await queue.finish(shared.files)
      await settle()
      await queue.cancel(shared.database)
      const own = await batch()
      await queue.finish(own.database)
      await queue.fail(own.files)

      await advanceUntil(async () => {
        const [first] = (await schedules.overview([weekly.id])).runs
        expect(
          first?.targetRuns.map(({ status, target }) => [target.kind, status])
        ).toEqual([
          ["app", "failed"],
          ["database", "succeeded"],
        ])
      }, 500)
    })

    // Waiting again for each target held the schedule, and its later steps,
    // for another six hours.
    it("give up on one that is never made when its own schedule does", async () => {
      const { schedules } = await bothRunning()
      const hourMs = 60 * minuteMs

      await vi.advanceTimersByTimeAsync(6 * hourMs)

      for (const schedule of [nightly, weekly]) {
        await advanceUntil(async () => {
          const [latest] = (await schedules.overview([schedule.id])).runs
          expect(latest?.status).toBe("failed")
          expect(latest!.finishedAt - latest!.startedAt).toBeLessThan(
            7 * hourMs
          )
        }, 500)
      }
    })
  })

  // It holds the server as it was before the stop, still being written to.
  it("don't take one that started before their stop step for one after it", async () => {
    const { queue, schedules } = await manager({
      findInstance: async () => ({}),
      runPower: async () => {
        await queue.put(manual)
        expect((await queue.next())?.taskId).toBe(manual.taskId)
        await vi.advanceTimersByTimeAsync(1_000)
      },
    })
    await schedules.apply({ ...other, actions: [stop, ...other.actions] })
    await run(schedules, other)

    expect((await nextBackup(queue)).input).toMatchObject({
      reason: "scheduled",
    })
  })

  it("still leave a target to the schedule changing its power, and to their own last run", async () => {
    const { queue, schedules } = await manager({
      findInstance: async () => ({}),
    })
    const nightly = { ...projection, actions: [stop, localBackup] }
    const restart = { ...other, actions: [stop] }
    const third = {
      ...other,
      id: "3c1c7e3a-64f0-4a55-9a0e-5b8f7c6d1e33",
      name: "Hourly",
    }
    await schedules.apply(nightly)
    await schedules.apply(restart)
    await schedules.apply(third)
    await run(schedules, nightly)
    await nextBackup(queue)
    await vi.advanceTimersByTimeAsync(1_000)
    await run(schedules, restart)
    await run(schedules, third)
    await nextBackup(queue)
    await run(schedules, third)

    await advanceUntil(async () => {
      expect(await targetStatus(schedules, restart)).toBe("skipped_overlap")
      const { runs } = await schedules.overview([third.id], { history: true })
      expect(runs.map(({ targetRuns }) => targetRuns[0]?.status)).toContain(
        "skipped_overlap"
      )
    }, 500)
  })
})

describe("Relay scheduled backups to a bucket", () => {
  const nightly: RelayScheduleProjection = {
    ...projection,
    actions: [
      {
        destination: { kind: "storage", storageId: "d".repeat(12) },
        executions: [
          {
            destination: { kind: "s3" },
            mode: "full",
            targetId: "server-a",
            targetKind: "instance",
          },
        ],
        id: "c5a1b9d2-3e4f-4a6b-8c7d-9e0f1a2b3c4d",
        mode: "full",
        name: "Nightly",
        type: "backup",
      },
    ],
  }
  // The Hearths connected to the Relay, each answering what it is asked,
  // and the Relay's backup queue: what Hearth sends it, and what the Relay
  // queues itself, which for a bucket should be nothing.
  const hearths = (
    answer: (request: ScheduledBucketBackupRequest) => ReadonlyArray<unknown>
  ) => {
    const asked: Array<ScheduledBucketBackupRequest> = []
    const sent = new Map<string, RelayBackupTask>()
    const own: Array<string> = []
    return {
      asked,
      options: {
        takeBackups: async (inputs) =>
          inputs.map(({ taskId }) => {
            own.push(taskId)
            return { status: "succeeded", taskId } as never
          }),
        findInstance: async () => ({}),
        getBackup: async (taskId) => sent.get(taskId) ?? null,
        takeBucketBackups: (request) =>
          askHearthForBucketBackups(async (_operation, payload) => {
            asked.push(payload)
            return answer(payload).map((reply) => ({ payload: reply }))
          }, request),
      } satisfies Parameters<typeof manager>[0],
      own,
      // Hearth takes it, giving each backup IDs of its own, and sends its
      // task after `sendAfterMs`, or never.
      take(
        request: ScheduledBucketBackupRequest,
        sendAfterMs?: number,
        as: Partial<RelayBackupTask> = {}
      ) {
        const backups = request.members.map((member) => ({
          ...member,
          backupId: randomUUID(),
          shared: false,
          taskId: randomUUID(),
        }))
        if (sendAfterMs !== undefined) {
          setTimeout(() => {
            for (const { backupId, taskId } of backups) {
              sent.set(taskId, {
                backupId,
                startedAt: null,
                status: "succeeded",
                taskId,
                ...as,
              } as unknown as RelayBackupTask)
            }
          }, sendAfterMs)
        }
        return { backups, taken: true }
      },
    }
  }

  it("asks Hearth to take the backup, and waits for the task Hearth sends", async () => {
    // One Hearth doesn't know the schedule; the other takes the backup, and
    // its task arrives a little later, as a manual backup's does.
    const hearth = hearths((request) => [
      { reason: "Not this Hearth's schedule", taken: false },
      hearth.take(request, 5_000),
    ])
    const { schedules } = await manager(hearth.options)
    await schedules.apply(nightly)

    await runNow(schedules)

    await advanceUntil(
      async () =>
        expect((await latestRun(schedules))?.status).toBe("succeeded"),
      1_000
    )
    expect(hearth.asked).toMatchObject([
      {
        actionId: nightly.actions[0]!.id,
        members: [{ targetId: "server-a", targetKind: "instance" }],
        scheduleId: nightly.id,
      },
    ])
    expect(hearth.own).toEqual([])
  })

  it("carries on after a restart, once Hearth is back to say which backup it took", async () => {
    let connected = true
    let taken: ReturnType<typeof hearth.take> | undefined
    const hearth = hearths((request) => {
      if (!connected) return []
      // Asked again for the same run, Hearth answers the same IDs.
      taken ??= hearth.take(request, 60_000)
      return [taken]
    })
    const { restart, schedules } = await manager(hearth.options)
    await schedules.apply(nightly)
    await runNow(schedules)
    await advanceUntil(() => expect(hearth.asked).toHaveLength(1))
    connected = false
    schedules.close()

    const recovered = await restart()
    setTimeout(() => {
      connected = true
    }, 20_000)
    const worker = Effect.runFork(recovered.run())
    try {
      await advanceUntil(
        async () =>
          expect((await latestRun(recovered))?.status).toBe("succeeded"),
        1_000
      )
      const { runs } = await recovered.overview([projection.id])
      expect(runs).toHaveLength(1)
      expect(runs[0]?.targetRuns).toMatchObject([
        { attempts: [{ status: "succeeded" }], status: "succeeded" },
      ])
      expect(hearth.own).toEqual([])
    } finally {
      await Effect.runPromise(Fiber.interrupt(worker))
    }
  })

  it("waits for one Hearth says it shares, and asks for its own when that won't do", async () => {
    // Another schedule's, sent as Hearth answers.
    let other: Partial<RelayBackupTask> = {}
    const hearth = hearths((request) => {
      if (request.shareNone) return [hearth.take(request, 5_000)]
      const taken = hearth.take(request, 5_000, other)
      return [
        {
          ...taken,
          backups: taken.backups.map((backup) => ({ ...backup, shared: true })),
        },
      ]
    })
    const { schedules } = await manager(hearth.options)
    await schedules.apply(nightly)
    const succeeds = async (times: number) => {
      await runNow(schedules)
      await advanceUntil(async () => {
        const { runs } = await schedules.overview([nightly.id], {
          history: true,
        })
        expect(
          runs.filter(({ status }) => status === "succeeded")
        ).toHaveLength(times)
      }, 1_000)
    }

    await succeeds(1)
    expect(hearth.asked).toHaveLength(1)

    // Hearth hadn't heard that it began before this step was due.
    other = { startedAt: Date.now() }
    await vi.advanceTimersByTimeAsync(1_000)
    await succeeds(2)
    // Or someone cancelled it.
    other = { status: "cancelled" }
    await vi.advanceTimersByTimeAsync(1_000)
    await succeeds(3)
    expect(hearth.asked.map(({ shareNone }) => shareNone ?? false)).toEqual([
      false,
      false,
      true,
      false,
      true,
    ])
  })

  it("fails the step, rather than wait for good, when the task Hearth took never arrives", async () => {
    const hearth = hearths((request) => [hearth.take(request)])
    const { schedules } = await manager(hearth.options)
    await schedules.apply(nightly)

    await runNow(schedules)

    await advanceUntil(
      async () => expect((await latestRun(schedules))?.status).toBe("failed"),
      30_000
    )
    expect(hearth.own).toEqual([])
  })
})
