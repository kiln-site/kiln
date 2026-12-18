import { relayManagedDatabaseSchema } from "@workspace/contracts"
import { Effect } from "effect"

import { ExternalServiceError } from "@/effect/errors"
import { reserveInstanceIdEffect } from "@/effect/instance-ids"
import { promiseEffect } from "@/effect/promise"
import type { PersistedRelay } from "@/lib/relay-registry"

// Hearth's half of provisioning any kind of instance on a Relay: it prepares
// a job, records the instance, and claims the job, and undoes the record
// only once the Relay confirms the job won't run.

/** Cancels a prepared job, and drops Hearth's record once it's cancelled. */
export function compensatePreparedProvisioning(
  cancel: () => Promise<boolean>,
  unregister: () => Promise<void>
) {
  return promiseEffect(cancel).pipe(
    Effect.flatMap((cancelled) =>
      cancelled ? promiseEffect(unregister) : Effect.void
    ),
    Effect.catch(() => Effect.void)
  )
}

/**
 * Undoes a prepare that may or may not have reached the Relay. Once the
 * Relay answers the cancel, no job can run, so Hearth's record goes too;
 * if it can't be reached, the record stays so the instance can be deleted.
 */
export function abandonPreparedProvisioning(
  cancel: () => Promise<boolean>,
  unregister: () => Promise<void>
) {
  return promiseEffect(cancel).pipe(
    Effect.andThen(promiseEffect(unregister)),
    Effect.catch(() => Effect.void)
  )
}

/**
 * Reserves the instance ID a new game server gets. A retried request with
 * the same key gets the same ID, so it provisions the same server again.
 */
export function reserveServerInstanceIdEffect(
  requestKey: string,
  credentialId?: string | null
) {
  return reserveInstanceIdEffect(
    "server",
    `server.create:${requestKey}`,
    null,
    credentialId
  )
}

/**
 * Claims a prepared job. A claim that fails is cancelled; Hearth keeps its
 * record unless the Relay confirms the cancel, since the job may be running.
 * `unconfirmed` says what to do when neither is certain.
 */
export function claimPreparedProvisioning(input: {
  cancel: () => Promise<boolean>
  claim: () => Promise<unknown>
  unconfirmed: string
  unregister: () => Promise<void>
}): Promise<void> {
  return Effect.runPromise(
    promiseEffect(input.claim).pipe(
      Effect.asVoid,
      Effect.matchEffect({
        onFailure: (claimFailure) =>
          promiseEffect(input.cancel).pipe(
            Effect.matchEffect({
              onFailure: () =>
                Effect.fail(
                  new Error(
                    `Kiln could not confirm whether the Relay accepted provisioning. ${input.unconfirmed} ${
                      claimFailure instanceof Error
                        ? claimFailure.message
                        : "Relay claim failed"
                    }`,
                    { cause: claimFailure }
                  )
                ),
              onSuccess: (cancelled) =>
                cancelled
                  ? promiseEffect(input.unregister).pipe(
                      Effect.catch(() => Effect.void),
                      Effect.andThen(Effect.fail(claimFailure))
                    )
                  : Effect.void,
            })
          ),
        onSuccess: () => Effect.void,
      })
    )
  )
}

/**
 * The databases a Relay runs, as it lists them now: none when what it
 * answers can't be read as them.
 */
export const listRelayDatabasesEffect = Effect.fnUntraced(function* (
  relay: PersistedRelay
) {
  const { relayRpc } = yield* Effect.promise(
    () => import("@/lib/relay-connection")
  )
  const response = yield* Effect.tryPromise({
    try: (signal) =>
      relayRpc(relay, "database.list", {}, 10_000, undefined, signal),
    catch: (cause) =>
      ExternalServiceError.make({
        cause,
        message: "Could not read its databases from its Relay",
        service: "Relay",
      }),
  })
  const parsed = relayManagedDatabaseSchema.array().safeParse(response)
  return parsed.success ? parsed.data : []
})

/**
 * Where the databases among `ids` stand on their Relay: those it is still
 * making, and those it failed to make, by name. One it doesn't list is
 * neither, and nothing is read for none.
 */
export const databasesProvisioningEffect = Effect.fnUntraced(function* (
  relay: PersistedRelay,
  ids: ReadonlyArray<string>
) {
  if (ids.length === 0) return { failed: [], waiting: [] }
  const listed = (yield* listRelayDatabasesEffect(relay)).filter(({ id }) =>
    ids.includes(id)
  )
  return {
    failed: listed.flatMap(({ name, provisioning }) =>
      provisioning?.phase === "failed" ? [name] : []
    ),
    waiting: listed.flatMap(({ id, provisioning }) =>
      provisioning !== undefined && provisioning.phase !== "failed" ? [id] : []
    ),
  }
})
