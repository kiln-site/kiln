import { Schema } from "effect"
import type { Effect } from "effect"

import {
  alertChannelProblems,
  type AlertChannelProblem,
  type AlertChannelType,
  type AlertMention,
} from "@/lib/alert-channels"
import type { IconImage } from "@/effect/icons"
import type { AlertSeverity } from "@/lib/alerts"
import type { AlertContent } from "@/lib/notifications"

/** Whom a channel mentions for each severity. */
export type AlertMentions = Readonly<
  Record<AlertSeverity, ReadonlyArray<AlertMention>>
>

/** What a channel is told: an alert, and how it ended once it has. */
export interface AlertReport {
  readonly alert: AlertContent
  /** The icon of the instance it's about, when it has one of its own. */
  readonly icon: IconImage | null
  /** Whom this channel mentions for an alert as severe as this. */
  readonly mentions: ReadonlyArray<AlertMention>
  /** `ended` is over without having recovered, as when it was deleted. */
  readonly outcome: "ended" | "recovered" | null
  /** The Relay it's on, or is about, when Hearth still knows it. */
  readonly relayName: string | null
}

const problems = Object.keys(alertChannelProblems) as Array<AlertChannelProblem>

/** A channel's service couldn't be reached, or refused what it was sent. */
export class AlertChannelError extends Schema.TaggedError<AlertChannelError>()(
  "AlertChannelError",
  {
    /**
     * What went wrong in full, and what to do about it. Shown to those who
     * run Kiln, so it never quotes the address.
     */
    message: Schema.String,
    /** Trying again can't work until someone changes something. */
    permanent: Schema.Boolean,
    problem: Schema.Literals(problems),
    /** How long the service asked to be left alone. */
    retryAfterMs: Schema.optional(Schema.Number),
  }
) {}

/**
 * One service alerts can be sent to. Add another by adding its type to
 * `alertChannelTypes`, what its address looks like to `readChannelUrl`, and
 * its connector to `connectors.server.ts`; queueing, retries, storage and
 * pages are the same for every one.
 */
export interface AlertConnector<Address = unknown> {
  readonly type: AlertChannelType
  /** What is stored, encrypted, to reach a channel. */
  readonly address: Schema.Codec<Address, unknown>
  /** What a pasted address leads to, so none is added twice. */
  readonly identity: (url: URL) => string
  /**
   * Reaches a pasted address, saying hello there, so one that's saved is
   * known to work, or to need its signing secret first.
   */
  readonly connect: (url: URL) => Effect.Effect<
    {
      readonly address: Address
      /** What the service calls it. */
      readonly name: string
      /** Why it takes nothing until it's given the signing secret. */
      readonly refusal: AlertChannelError | null
      readonly signingSecret: string | null
    },
    AlertChannelError
  >
  /**
   * Sends something to look at, so someone can see it arrive, and whom its
   * alerts would mention, without notifying them.
   */
  readonly test: (
    address: Address,
    mentions: AlertMentions
  ) => Effect.Effect<void, AlertChannelError>
  /**
   * Says something new. Answers with what `revise` needs to find it again,
   * which is called right after: a service whose notifications can't show its
   * own layouts is sent words first, and laid out then.
   */
  readonly send: (
    address: Address,
    report: AlertReport
  ) => Effect.Effect<string | null, AlertChannelError>
  /**
   * Makes an earlier message say all of this, for a service that can. Without
   * it, only an alert opening and ending are sent, each on its own.
   */
  readonly revise?: (
    address: Address,
    messageId: string,
    report: AlertReport
  ) => Effect.Effect<void, AlertChannelError>
}
