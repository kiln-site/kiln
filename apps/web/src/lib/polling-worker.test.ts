import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test"

import {
  startPollingWorker,
  stopPollingWorkers,
  wakePollingWorker,
  type WorkerPass,
} from "@/lib/polling-worker"

// A queue of jobs, each due at a time, worked through the way Hearth's
// workers do: a pass does every due job, or reports when the next is due.
function jobQueue() {
  const queued = new Map<string, number>()
  const done: Array<string> = []
  let blockNextPass: Promise<void> | null = null
  const pass = async (): Promise<WorkerPass> => {
    const now = Date.now()
    const due = [...queued].filter(([, at]) => at <= now)
    if (due.length === 0) {
      const next = Math.min(...queued.values())
      return {
        outcome: "idle",
        nextAttemptAt: Number.isFinite(next) ? next : null,
      }
    }
    const blocker = blockNextPass
    blockNextPass = null
    if (blocker) await blocker
    for (const [job] of due) {
      queued.delete(job)
      done.push(job)
    }
    return { outcome: "worked" }
  }
  return {
    done,
    pass,
    queue(job: string, dueInMs = 0) {
      queued.set(job, Date.now() + dueInMs)
    },
    blockNextPass(until: Promise<void>) {
      blockNextPass = until
    },
  }
}

describe("polling worker", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(async () => {
    await stopPollingWorkers()
    vi.useRealTimers()
  })

  it("does a job queued during a pass right after that pass", async () => {
    const jobs = jobQueue()
    let finishPass = () => {}
    jobs.blockNextPass(
      new Promise((resolve) => {
        finishPass = resolve
      })
    )
    jobs.queue("first")
    startPollingWorker("Notifications.push", jobs.pass)
    await vi.advanceTimersByTimeAsync(10)

    // Queued after the running pass looked for due jobs.
    jobs.queue("second")
    wakePollingWorker("Notifications.push")
    finishPass()
    await vi.advanceTimersByTimeAsync(10)

    expect(jobs.done).toEqual(["first", "second"])
  })

  it("keeps working after a pass fails", async () => {
    const jobs = jobQueue()
    let failing = true
    startPollingWorker("Notifications.push", () =>
      failing ? Promise.reject(new Error("MySQL is down")) : jobs.pass()
    )
    await vi.advanceTimersByTimeAsync(10)

    jobs.queue("after the outage")
    failing = false
    await vi.advanceTimersByTimeAsync(2_000)

    expect(jobs.done).toEqual(["after the outage"])
  })
})
