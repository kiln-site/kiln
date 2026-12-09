import { Effect, Schema } from "effect"

import { relayConnectionSnapshot } from "@/lib/relay-connection"

/**
 * An instance its Relay failed to create. Its Relay is there and keeps it as
 * it failed, so whatever is asked of it but its deletion fails for this
 * reason, not for want of the Relay. `reason` is what the Relay said of the
 * failure, as Hearth's pages show it; null when it said nothing.
 */
export class InstanceCreationFailedError extends Schema.TaggedError<InstanceCreationFailedError>()(
  "InstanceCreationFailedError",
  {
    id: Schema.String,
    name: Schema.String,
    reason: Schema.NullOr(Schema.String),
  }
) {}

/**
 * Refuses to act on a game server whose creation failed on its Relay, from
 * what the Relay last pushed Hearth. A Relay Hearth isn't connected to says
 * nothing here, and whatever asks it finds that out itself.
 */
export const refuseFailedCreation = (target: {
  readonly id: string
  readonly kind: string
  readonly relayId: string | null
}): Effect.Effect<void, InstanceCreationFailedError> =>
  Effect.suspend(() => {
    if (target.kind !== "server" || target.relayId === null) return Effect.void
    const instance = relayConnectionSnapshot(target.relayId)?.instances.find(
      ({ id }) => id === target.id
    )
    return instance?.provisioning?.phase === "failed"
      ? Effect.fail(
          new InstanceCreationFailedError({
            id: target.id,
            name: instance.name,
            reason: instance.provisioning.error,
          })
        )
      : Effect.void
  })
