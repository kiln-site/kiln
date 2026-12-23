import { longestWorkWaitMs, type RelayWork } from "@workspace/contracts"
import { Clock, Effect } from "effect"

import { deploymentTimingsEffect } from "@/effect/app-deployments"
import { runAppEffect } from "@/effect/runtime"
import { relayWork } from "@/lib/relay-connection"

const minute = 60_000

// A deployment gets half as long again as the longest of its instance's
// latest successful ones, so one that's a little slow still finishes.
const slack = 1.5
const shortestMs = 2 * minute
// Past its time, or only just found, it still gets a moment.
const graceMs = minute

/**
 * How long a Relay about to restart waits for what it's doing: until each
 * deployment running has had the time its instance's usually take, and some
 * more. A restore, which can't always be repeated, gets the longest wait, as
 * does a deployment with nothing to go by, such as an App's first.
 */
export const relayWorkWaitEffect = Effect.fn("relay.work.wait")(function* (
  relayId: string,
  work: RelayWork | null = relayWork(relayId)
) {
  // Nothing the Relay said, yet something may start before it stops, as while
  // an update's images are pulled, with nothing to go by. It waits only if it
  // finds something then.
  if (!work || work.deployments + work.restores === 0) return longestWorkWaitMs
  if (work.restores > 0) return longestWorkWaitMs
  const now = yield* Clock.currentTimeMillis
  const running = yield* deploymentTimingsEffect(relayId)
  // What the Relay does that Hearth has no record of, as for another
  // Hearth's.
  let waitMs = running.length < work.deployments ? longestWorkWaitMs : graceMs
  for (const { startedAt, tookMs } of running) {
    const usual =
      tookMs.length === 0
        ? longestWorkWaitMs
        : Math.max(shortestMs, Math.max(...tookMs) * slack)
    waitMs = Math.max(waitMs, startedAt + usual - now)
  }
  waitMs = Math.round(Math.min(waitMs, longestWorkWaitMs))
  yield* Effect.annotateCurrentSpan({
    "relay.id": relayId,
    "relay.wait.limit_ms": waitMs,
  })
  return waitMs
})

export const relayWorkWait = (relayId: string): Promise<number> =>
  runAppEffect("relay.work.wait", relayWorkWaitEffect(relayId))
