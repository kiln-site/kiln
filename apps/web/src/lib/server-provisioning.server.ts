/**
 * Provisions a game server on a Relay: reserves it in Hearth, prepares it on
 * the Relay, registers it, and claims the Relay's provisioning job, undoing
 * each step if a later one fails. Retrying with the same idempotency key
 * resumes the same server. Creating one from the dialog and copying one
 * both go through here.
 */
import { Effect } from "effect"
import { z } from "zod"
import {
  instanceIdSchema,
  relayCreateInstanceSchema,
  relayInstanceSchema,
} from "@workspace/contracts"

import { RelayUnavailableError } from "@/effect/errors"
import { promiseEffect } from "@/effect/promise"
import { forkAppEffect } from "@/effect/runtime"
import {
  registerPreparedInstance,
  reservePreparedInstance,
  unregisterInstance,
} from "@/lib/instance-registry"
import {
  claimPreparedProvisioning,
  compensatePreparedProvisioning,
} from "@/lib/provisioning.server"
import { invalidateRelayCache, relayCachePolicy } from "@/lib/relay-client"
import type { PersistedRelay } from "@/lib/relay-registry"
import { publishRealtimeChange } from "@/lib/realtime-source.server"
import { beginServerInstall } from "@/lib/server-deployments.server"
import { deleteInstanceDeploymentsEffect } from "@/effect/app-deployments"
import { runAppEffect } from "@/effect/runtime"
import { requestRelay } from "@/server/bricks.server"

const cancelProvisioningResultSchema = z.object({
  cancelled: z.boolean(),
  instanceId: instanceIdSchema,
})

export async function provisionServer(input: {
  readonly relay: PersistedRelay
  readonly create: z.output<typeof relayCreateInstanceSchema>
  /** The request's key, scoped to who asked as Hearth's reservation is. */
  readonly idempotencyKey: string
  /** Reserved for the request (`reserveServerInstanceIdEffect`). */
  readonly instanceId: string
  /** Who owns the new server. */
  readonly ownerId: string
  /** Who asked for it, whose install it is. */
  readonly requestedBy: string
  /** How the Relay is told who asked (`relaySubject`), for its audit. */
  readonly subject: string
}): Promise<z.output<typeof relayInstanceSchema>> {
  const { idempotencyKey, instanceId, ownerId, relay, requestedBy, subject } =
    input
  const cancelProvisioning = () =>
    requestRelay(
      relay,
      `/v1/instances/${encodeURIComponent(instanceId)}/provision`,
      { method: "DELETE" },
      30_000,
      subject
    ).then((result) => cancelProvisioningResultSchema.parse(result).cancelled)
  const unregister = () => unregisterInstance(relay.id, instanceId)
  await reservePreparedInstance(relay.id, { id: instanceId }, ownerId)
  const instance = await Effect.runPromise(
    promiseEffect(() =>
      requestRelay(
        relay,
        "/v1/instance-provisioning",
        {
          method: "POST",
          body: JSON.stringify({ ...input.create, idempotencyKey, instanceId }),
        },
        30_000,
        subject
      )
    ).pipe(
      Effect.map(relayInstanceSchema.parse),
      // The key is this request's alone, so the Relay answers with the
      // server Hearth reserved for it or none.
      Effect.filterOrFail(
        (created) => created.id === instanceId,
        () =>
          new Error(
            "The Relay answered this request with another game server than Hearth reserved for it"
          )
      ),
      Effect.tapError((error) =>
        // The Relay refused it because another request's job holds the
        // key or this instance. That job stays and may be claimed yet, so
        // nothing is undone: a cancel by instance would take it away.
        error instanceof RelayUnavailableError &&
        error.code === "state_conflict"
          ? Effect.void
          : compensatePreparedProvisioning(cancelProvisioning, unregister)
      )
    )
  )
  await Effect.runPromise(
    promiseEffect(() =>
      registerPreparedInstance(relay.id, instance, ownerId)
    ).pipe(
      Effect.tapError(() =>
        compensatePreparedProvisioning(cancelProvisioning, unregister)
      )
    )
  )
  // Its install is a deployment, recorded before the Relay can start it;
  // the Relay keeps its log under the same ID.
  const deploymentId = await beginServerInstall({
    brickId:
      input.create.recipeDefinition?.metadata.id ?? instance.brickId ?? null,
    brickName: input.create.recipeDefinition?.metadata.name ?? null,
    instanceId: instance.id,
    relayId: relay.id,
    userId: requestedBy,
  })
  await claimPreparedProvisioning({
    cancel: cancelProvisioning,
    unconfirmed: "Retry the unchanged request to resume the same server.",
    claim: () =>
      requestRelay(
        relay,
        `/v1/instances/${encodeURIComponent(instance.id)}/provision`,
        { method: "POST", body: JSON.stringify({ deploymentId }) },
        30_000,
        subject
      ),
    // A server that never was has no deployments.
    unregister: async () => {
      await unregister()
      await runAppEffect(
        "deployments.deleteInstance",
        deleteInstanceDeploymentsEffect("server", instance.id)
      )
    },
  })
  forkAppEffect(
    "relay.snapshot.invalidate",
    invalidateRelayCache(relayCachePolicy.snapshot(relay.id))
  )
  publishRealtimeChange({
    directoryChanged: true,
    instance,
    relayId: relay.id,
    type: "instance.upsert",
  })
  return instance
}
