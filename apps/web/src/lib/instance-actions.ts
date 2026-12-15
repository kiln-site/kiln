import type {
  appServiceLimitsSchema,
  RelayPowerAction,
  ResourceLimitsInput,
} from "@workspace/contracts"
import type { z } from "zod"

import type {
  PortAddInput,
  PortRemoveInput,
  PortUpdateInput,
} from "@/lib/instance-verbs/kind.server"
import type {
  InstanceDeployAnswer,
  InstanceLimitsAnswer,
  InstancePortAnswer,
  InstancePowerAnswer,
  InstanceRenameAnswer,
} from "@/lib/instance-verbs/registry.server"
import type { DeleteConfirmation } from "@/lib/delete-confirmation"
import {
  createInstancePort,
  deleteInstance,
  deleteInstancePort,
  deployInstance,
  powerInstance,
  renameInstance,
  saveInstanceLimits,
  saveInstancePort,
} from "@/server/instances"

// What every instance can be asked to do, from a page. Each is one server
// function for every kind, which finds the instance by its ID and answers
// under its kind. A page says which instance it shows, so it gets that
// kind's answer, and so an ID that Hearth holds as something else is
// refused before anything changes rather than acted on.

type AppServiceLimits = z.infer<typeof appServiceLimitsSchema>

type OfKind<Answer, Kind> = Extract<Answer, { readonly kind: Kind }>

/**
 * The instance a page shows: its ID, its kind, and the Relay it is on, or
 * none for a tunnel. All three are sent, so what the page shows is checked
 * against what Hearth's directory holds for that ID before anything changes.
 */
export interface ShownInstance<Kind extends string> {
  readonly id: string
  readonly kind: Kind
  readonly relayId: Kind extends "tunnel" ? null : string
}

// Narrows an answer to its page's kind. The server refuses an ID that
// isn't that kind before it changes anything, so this never fails after
// one that went through.
function ofKind<Answer extends { readonly kind: string }, Kind extends string>(
  answer: Answer,
  kind: Kind
): OfKind<Answer, Kind> {
  if (answer.kind !== kind) {
    throw new Error(`Expected a ${kind}, but this is a ${answer.kind}`)
  }
  return answer as OfKind<Answer, Kind>
}

/** Starts, stops, restarts or kills an instance. */
export async function changeInstancePower<
  Kind extends InstancePowerAnswer["kind"],
>(instance: ShownInstance<Kind>, action: RelayPowerAction) {
  return ofKind(
    await powerInstance({ data: { ...instance, action } }),
    instance.kind
  )
}

/** Deploys an instance again as it is set up. */
export async function deployInstanceAgain<
  Kind extends InstanceDeployAnswer["kind"],
>(instance: ShownInstance<Kind>, options: { noCache?: boolean } = {}) {
  return ofKind(
    await deployInstance({
      data: { ...instance, ...(options.noCache && { noCache: true }) },
    }),
    instance.kind
  )
}

/**
 * Changes an instance's limits: a game server's or a database's own, or
 * each of an App's services'.
 */
export async function changeInstanceLimits<
  Kind extends InstanceLimitsAnswer["kind"],
>(
  instance: ShownInstance<Kind>,
  limits: Kind extends "app"
    ? { serviceLimits: AppServiceLimits }
    : { limits: ResourceLimitsInput }
) {
  return ofKind(
    await saveInstanceLimits({ data: { ...instance, ...limits } }),
    instance.kind
  )
}

/** Renames an instance. */
export async function renameInstanceTo<
  Kind extends InstanceRenameAnswer["kind"],
>(instance: ShownInstance<Kind>, name: string) {
  return ofKind(
    await renameInstance({ data: { ...instance, name } }),
    instance.kind
  )
}

/**
 * One change of an instance's ports: a port added, or one changed or
 * removed, named as its kind names it (a game server's allocation ID, an
 * App's `8080-tcp`).
 */
export type InstancePortChange =
  | ({ readonly action: "add" } & PortAddInput)
  | ({ readonly action: "update" } & PortUpdateInput)
  | ({ readonly action: "remove" } & PortRemoveInput)

/**
 * Adds, changes or removes one of a game server's or an App's ports. Its
 * kind's rules are the server's, which refuses what breaks them in its own
 * words.
 */
export async function changeInstancePort<
  Kind extends InstancePortAnswer["kind"],
>(instance: ShownInstance<Kind>, change: InstancePortChange) {
  return ofKind(await sentPortChange(instance, change), instance.kind)
}

function sentPortChange(
  instance: ShownInstance<InstancePortAnswer["kind"]>,
  change: InstancePortChange
) {
  switch (change.action) {
    case "add": {
      const { action: _add, ...port } = change
      return createInstancePort({ data: { ...instance, ...port } })
    }
    case "update": {
      const { action: _update, ...port } = change
      return saveInstancePort({ data: { ...instance, ...port } })
    }
    case "remove": {
      const { action: _remove, ...port } = change
      return deleteInstancePort({ data: { ...instance, ...port } })
    }
  }
}

/**
 * Deletes an instance: a game server, an App or a database. A game server
 * or a database is backed up first when `createBackup` says so, to
 * `storageId` or its Relay's disk; an App, which has no final backup, takes
 * the volumes named in `volumeIds` with it.
 */
export async function deleteInstanceConfirmed<
  Kind extends "server" | "app" | "database",
>(
  instance: ShownInstance<Kind>,
  options: DeleteConfirmation & {
    readonly createBackup: boolean
    readonly storageId?: string | null
    readonly volumeIds?: ReadonlyArray<string>
  }
) {
  const { volumeIds, ...asked } = options
  return deleteInstance({
    data: {
      ...instance,
      ...asked,
      ...(volumeIds && { volumeIds: [...volumeIds] }),
    },
  })
}
