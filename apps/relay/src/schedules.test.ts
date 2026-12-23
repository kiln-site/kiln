import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setImmediate as yieldToEventLoop } from "node:timers/promises"

import type { RelayBackupTask } from "@workspace/contracts"
import type { RelayScheduleProjection } from "@workspace/contracts/schedules"
import { Effect, Fiber, ManagedRuntime } from "effect"
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vite-plus/test"

import { makeRelayStateLayer, RelayStateStore } from "./effect/state.js"
import { ScheduleManager, type ScheduleManagerOptions } from "./schedules.js"

beforeEach(() => {
  // Only virtual time is faked; immediates and file I/O stay real so the
  // Effect scheduler and schedule persistence keep running.
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
  vi.setSystemTime(new Date("2026-01-15T12:00:30.000Z"))
})

afterEach(() => {
  vi.useRealTimers()
})

/** Lets real I/O run, without any time passing, until `assertion` holds. */
async function eventually(assertion: () => void | Promise<void>) {
  for (let turn = 0; ; turn += 1) {
    try {
      return await assertion()
    } catch (error) {
      if (turn > 10_000) throw error
    }
    await vi.advanceTimersByTimeAsync(0)
    await yieldToEventLoop()
  }
}

const unused = () => Promise.reject<never>(new Error("not used"))

// A Relay's schedules on a fresh state store, and how to start them again.
async function relaySchedules(overrides: Partial<ScheduleManagerOptions>) {
  const directory = await mkdtemp(join(tmpdir(), "kiln-schedules-"))
  const runtime = ManagedRuntime.make(
    makeRelayStateLayer(join(directory, "relay.sqlite"))
  )
  const { schedules: state } = await runtime.runPromise(RelayStateStore)
  const start = async () => {
    const schedules = await ScheduleManager.make({
      findInstance: async () => null,
      findVolume: async () => null,
      getBackup: async () => null,
      isPaused: () => false,
      listAppIds: async () => new Set(),
      listDatabaseIds: async () => new Set(),
      platformTargetId: () => "platform",
      powerIntent: () => "0",
      relayId: "relay-a",
      runContainerCommand: unused,
      runPower: unused,
      sendConsoleCommand: unused,
      state,
      stateDirectory: directory,
      takeBackups: unused,
      takeBucketBackups: unused,
      ...overrides,
    })
    onTestFinished(() => schedules.close())
    return schedules
  }
  onTestFinished(async () => {
    await runtime.dispose()
    await rm(directory, { force: true, recursive: true })
  })
  return { restart: start, schedules: await start() }
}

const appId = "a".repeat(12)
const databaseId = "d".repeat(12)
const volumeId = "2".repeat(40)

const schedule: Omit<RelayScheduleProjection, "actions" | "targets"> = {
  cron: "daily",
  enabled: true,
  id: "14bb1e12-fab9-45f3-8f85-ae22d2f074e5",
  name: "Nightly",
  revision: 1,
}
const server = {
  id: "server-a",
  kind: "instance",
  name: "Server A",
  relayId: "relay-a",
} as const
const database = {
  id: databaseId,
  kind: "database",
  name: "Main database",
  relayId: "relay-a",
} as const

const runNow = (schedules: ScheduleManager) =>
  schedules.runNow({ revision: 1, scheduleId: schedule.id })
const latestRun = async (schedules: ScheduleManager) =>
  (await schedules.overview([schedule.id])).runs[0]

describe("Relay schedules", () => {
  it("never runs a stored command or kill on a database it doesn't name", async () => {
    const ran: Array<string> = []
    const { schedules } = await relaySchedules({
      findInstance: async () => ({}),
      listDatabaseIds: async () => new Set([databaseId]),
      runPower: async (kind, id, action) => {
        ran.push(`${kind}:${id}:${action}`)
      },
      sendConsoleCommand: async (instanceId, command) => {
        ran.push(`instance:${instanceId}:${command}`)
      },
    })
    // No step names its targets, so each means the game server alone.
    await schedules.apply({
      ...schedule,
      actions: [
        {
          command: "say hello",
          id: "8ff172c1-dc22-45fa-8457-b899ca25a8f8",
          type: "console_command",
        },
        {
          action: "kill",
          id: "0e9a7f5c-77e8-4b39-8c1a-6d5bb9c0b3a1",
          type: "power",
        },
      ],
      targets: [server, database],
    })

    await runNow(schedules)

    await eventually(async () =>
      expect((await latestRun(schedules))?.status).toBe("succeeded")
    )
    expect(ran).toEqual([
      "instance:server-a:say hello",
      "instance:server-a:kill",
    ])
    expect((await latestRun(schedules))?.targetRuns[1]).toMatchObject({
      attempts: [{ status: "skipped_policy" }, { status: "skipped_policy" }],
      target: { kind: "database" },
    })
  })

  it("reports a command the Relay stopped during as unknown and never runs it again", async () => {
    const commands: Array<string> = []
    const { restart, schedules } = await relaySchedules({
      listDatabaseIds: async () => new Set([databaseId]),
      // The Relay stops while it runs, so it never answers.
      runContainerCommand: (_target, command) => {
        commands.push(command)
        return new Promise(() => undefined)
      },
    })
    const step = (id: string, command: string) => ({
      authorizedTargets: 2 as const,
      command,
      id,
      targetKeys: [`relay-a:database:${databaseId}`],
      type: "console_command" as const,
    })
    await schedules.apply({
      ...schedule,
      actions: [
        step("5d8f43a2-6a0e-4d36-9c11-3b1f4f5e2a10", "./migrate"),
        step("a4c1e6b9-2f7d-4c0a-8e35-7b9d2c6f1e44", "./vacuum"),
      ],
      targets: [database],
    })
    await runNow(schedules)
    await eventually(() => expect(commands).toEqual(["./migrate"]))
    schedules.close()

    const recovered = await restart()
    expect(await latestRun(recovered)).toMatchObject({
      status: "interrupted",
      targetRuns: [
        { attempts: [{ status: "unknown" }], status: "interrupted" },
      ],
    })
    // The worker carries on with later occurrences, never this one again.
    const worker = Effect.runFork(recovered.run())
    try {
      await vi.advanceTimersByTimeAsync(30 * 60_000)
      await yieldToEventLoop()
      expect(commands).toEqual(["./migrate"])
      expect((await recovered.overview([schedule.id])).runs).toHaveLength(1)
    } finally {
      await Effect.runPromise(Fiber.interrupt(worker))
    }
  })

  // Stopped is chosen so an App's files and its database agree. Dumped as
  // the App runs, the database would be of another moment than the files.
  it("takes a stopped step's database in one batch with its App's volumes", async () => {
    const made: Array<
      Parameters<ScheduleManagerOptions["takeBackups"]>[0][number]
    > = []
    const { schedules } = await relaySchedules({
      listAppIds: async () => new Set([appId]),
      listDatabaseIds: async () => new Set([databaseId]),
      takeBackups: async (inputs) => {
        made.push(...inputs)
        return inputs.map(
          (input) =>
            ({
              backupId: input.backupId,
              input,
              status: "succeeded",
              taskId: input.taskId,
            }) as unknown as RelayBackupTask
        )
      },
    })
    const local = {
      destination: { kind: "local" as const },
      mode: "full" as const,
    }
    await schedules.apply({
      ...schedule,
      actions: [
        {
          ...local,
          consistency: "stopped",
          executions: [
            {
              ...local,
              appIds: [appId],
              targetId: volumeId,
              targetKind: "volume",
            },
            { ...local, targetId: databaseId, targetKind: "database" },
          ],
          id: "e7c3d1f4-5a6b-4c8d-9e0f-1a2b3c4d5e6f",
          name: "Nightly",
          type: "backup",
        },
      ],
      targets: [
        { id: appId, kind: "app", name: "Site", relayId: "relay-a" },
        database,
      ],
    })

    await runNow(schedules)

    await eventually(async () =>
      expect((await latestRun(schedules))?.status).toBe("succeeded")
    )
    const tasks = made.filter(
      ({ taskId }, index) =>
        made.findIndex((input) => input.taskId === taskId) === index
    )
    expect(tasks.map((input) => input.target.kind).sort()).toEqual([
      "database",
      "volume",
    ])
    // One stopped window for the two: the dump waits for the App to stop.
    const batches = tasks.map((input) => input.batch)
    expect(new Set(batches.map((batch) => batch?.id)).size).toBe(1)
    expect(batches.map((batch) => batch?.size)).toEqual([2, 2])
    expect(tasks.map((input) => input.consistency)).toEqual([
      "stopped",
      "stopped",
    ])
  })
})
