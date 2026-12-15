import { Effect, Schema } from "effect"

import { relayConnectionSnapshot } from "@/lib/relay-connection"

/** A game server its Relay failed to create; only deleting it is allowed. */
export class InstanceCreationFailedError extends Schema.TaggedError<InstanceCreationFailedError>()(
  "InstanceCreationFailedError",
  {
    id: Schema.String,
    name: Schema.String,
    reason: Schema.NullOr(Schema.String),
  }
) {}

/** Refuses a game server whose creation failed, per the Relay's last snapshot. */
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
