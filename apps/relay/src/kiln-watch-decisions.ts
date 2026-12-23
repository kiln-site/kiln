import type { KilnOutage, KilnOutageKind } from "@workspace/contracts"

/** What one look at Kiln found. */
export interface KilnLook {
  /** What's wrong, or why it can't be told. */
  readonly detail: string | null
  readonly state: "failing" | "unknown" | "working"
  /**
   * Whether something answered, which shows that what's wrong isn't this
   * Relay's own network.
   */
  readonly answered: boolean
}

/** How Kiln stands, going by every look at it. */
export type KilnVerdict =
  | { readonly state: "working" }
  | { readonly detail: string; readonly state: "unknown" }
  | {
      readonly certain: boolean
      readonly detail: string
      readonly kind: KilnOutageKind
      readonly state: "failing"
    }

/** An outage from its first failed look, told of once it lasts. */
export interface KilnTrouble {
  readonly certain: boolean
  readonly detail: string
  readonly id: string
  readonly kind: KilnOutageKind
  readonly since: number
  /** Whether it has lasted long enough to tell of. */
  readonly telling: boolean
  /** Since when Kiln works again, while that has yet to last. */
  readonly workingSince: number | null
}

export interface KilnWatchProgress {
  /** The newest outage that's over. */
  readonly last: KilnOutage | null
  readonly trouble: KilnTrouble | null
}

/** A quick restart is over by then. */
export const TELLS_AFTER_MS = 3 * 60_000
/** Kiln answers now and then between crashes. */
export const RECOVERS_AFTER_MS = 60_000

/**
 * Kiln works if its address answers, whatever else is wrong. An address that
 * never answered this Relay may not be meant to, so only `known` ones fail.
 */
export function judgeKiln({
  address,
  hearth,
  known,
}: {
  readonly address: KilnLook
  /** Hearth's own container, when that's beside this Relay. */
  readonly hearth: KilnLook | null
  readonly known: boolean
}): KilnVerdict {
  if (address.state === "working") return { state: "working" }
  if (hearth?.state === "failing") {
    return {
      certain: true,
      detail: hearth.detail ?? "Hearth isn't working",
      kind: "stopped",
      state: "failing",
    }
  }
  if (known && address.state === "failing") {
    return {
      certain: address.answered,
      detail: address.detail ?? "It doesn't answer",
      kind: "unreachable",
      state: "failing",
    }
  }
  if (hearth?.state === "working" && !known) return { state: "working" }
  return {
    detail: address.detail ?? hearth?.detail ?? "It can't be told",
    state: "unknown",
  }
}

/**
 * Follows an outage from look to look. What can't be told changes nothing,
 * and one that's over before it was told of never was one.
 */
export function followKiln({
  newId,
  now,
  progress,
  quietUntil,
  verdict,
}: {
  readonly newId: () => string
  readonly now: number
  readonly progress: KilnWatchProgress
  /** Until when nothing new is told of, as while Hearth is updated. */
  readonly quietUntil: number
  readonly verdict: KilnVerdict
}): KilnWatchProgress {
  const { trouble } = progress
  if (verdict.state === "unknown") return progress
  if (verdict.state === "failing") {
    const { certain, detail, kind } = verdict
    const since = trouble?.since ?? now
    const telling =
      trouble?.telling === true ||
      (now - since >= TELLS_AFTER_MS && now >= quietUntil)
    return {
      ...progress,
      trouble: {
        // What it was told as is what it stays.
        ...(trouble?.telling === true
          ? { detail: trouble.detail, kind: trouble.kind }
          : { detail, kind }),
        certain: certain || trouble?.certain === true,
        id: trouble?.id ?? newId(),
        since,
        telling,
        workingSince: null,
      },
    }
  }
  if (!trouble) return progress
  if (!trouble.telling) return { ...progress, trouble: null }
  const workingSince = trouble.workingSince ?? now
  if (now - workingSince < RECOVERS_AFTER_MS) {
    return { ...progress, trouble: { ...trouble, workingSince } }
  }
  const { certain, detail, id, kind, since } = trouble
  return {
    last: certain
      ? { detail, id, kind, since, until: workingSince }
      : progress.last,
    trouble: null,
  }
}
