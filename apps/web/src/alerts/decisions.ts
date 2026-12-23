import type { AlertSubject } from "@/lib/alerts"

/** Something a source finds wrong now. */
export interface AlertCondition {
  /** Whoever caused it: they know, so they aren't told. */
  readonly actorUserId?: string | null
  /** Names what is wrong with what, the same each time it is read. */
  readonly key: string
  /**
   * Whether it is news. One that isn't, such as a backup that failed long
   * ago, keeps its alert open but doesn't open one.
   */
  readonly news: boolean
  /** Since when it's wrong, if the source knows better than its first look. */
  readonly since?: number
  readonly subject: AlertSubject
  /**
   * Alerts that explain this one, by their keys: those told of one that's
   * open aren't told of this too.
   */
  readonly toldBy?: ReadonlyArray<string>
}

/**
 * What became of something a source no longer finds wrong: it `recovered`,
 * or it `ended` without doing so, as when someone stopped or deleted it, or
 * the source can't tell for now.
 */
export type AlertOutcome = "ended" | "recovered" | "unknown"

/** What a source found, in one look. */
export interface AlertReading {
  readonly conditions: ReadonlyArray<AlertCondition>
  readonly outcome: (key: string) => AlertOutcome
}

/** How long something must stay so before it counts, against flapping. */
export interface AlertPatience {
  readonly opensAfterMs: number
  readonly recoversAfterMs: number
}

/**
 * Since when each key has been other than its alert says: wrong with no
 * alert open, or right with one open.
 */
export type AlertsPending = ReadonlyMap<string, number>

/**
 * What a reading changes: which alerts open, which end and how, and what is
 * still waiting out its patience. What a source can't tell changes nothing:
 * an alert stays open while a Relay is away, and something wrong before it
 * went still counts from then.
 */
export function decideAlerts({
  now,
  open,
  patience,
  pending,
  reading,
}: {
  now: number
  open: ReadonlySet<string>
  patience: AlertPatience
  pending: AlertsPending
  reading: AlertReading
}): {
  readonly ending: ReadonlyArray<{
    readonly key: string
    readonly recovered: boolean
  }>
  readonly opening: ReadonlyArray<AlertCondition>
  readonly pending: AlertsPending
} {
  const waiting = new Map<string, number>()
  const opening: Array<AlertCondition> = []
  const ending: Array<{ key: string; recovered: boolean }> = []
  const wrong = new Set<string>()
  for (const condition of reading.conditions) {
    const { key } = condition
    if (wrong.has(key)) continue
    wrong.add(key)
    if (open.has(key) || !condition.news) continue
    const since = pending.get(key) ?? now
    if (now - since >= patience.opensAfterMs) opening.push(condition)
    else waiting.set(key, since)
  }
  for (const [key, since] of pending) {
    if (wrong.has(key) || open.has(key)) continue
    if (reading.outcome(key) === "unknown") waiting.set(key, since)
  }
  for (const key of open) {
    if (wrong.has(key)) continue
    const outcome = reading.outcome(key)
    if (outcome === "unknown") continue
    if (outcome === "ended") {
      ending.push({ key, recovered: false })
      continue
    }
    const since = pending.get(key) ?? now
    if (now - since >= patience.recoversAfterMs)
      ending.push({ key, recovered: true })
    else waiting.set(key, since)
  }
  return { ending, opening, pending: waiting }
}
