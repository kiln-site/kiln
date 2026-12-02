import {
  appNameSchema,
  appServiceLimitsSchema,
  instanceNouns,
  instancePowerPermission,
  relayAppSchema,
} from "@workspace/contracts"
import { Effect } from "effect"
import { z } from "zod"

import { KilnFileError, ResourceNotFoundError } from "@/effect/errors"
import {
  heldByKilnFileMessage,
  loadAppConfigEffect,
  renameAppRecordEffect,
  updateAppConfigEffect,
} from "@/effect/managed-apps"
import { promiseEffect } from "@/effect/promise"
import { requireRelayPermissionEffect } from "@/lib/access-control"
import { askAppDeploymentEffect } from "@/lib/app-deployments.server"
import { appOwnsVolume } from "@/lib/app-volumes"
import { requireDeleteConfirmationEffect } from "@/lib/delete-confirmation.server"
import { heldByKilnFile } from "@/lib/kiln-file.server"
import type { PersistedRelay } from "@/lib/relay-registry"
import type { Asker } from "@/operations/operation"
import { publishAppChange } from "@/server/app-access"
import { readRelayVolumes } from "@/server/app-backups.server"

import {
  askRelay,
  asked,
  relayOf,
  resourceVerb,
  type InstanceVerbs,
  type Located,
} from "./kind.server"

// Hearth keeps an App's name and configuration, and its Relay runs what
// that says. A change is answered with the App as its Relay has it now.

const limitsSchema = z.object({ serviceLimits: appServiceLimitsSchema })
const nameSchema = z.object({ name: appNameSchema })

// The App as Hearth keeps it. One deleted since keeps its ID in the
// directory, and is no App to change.
const savedApp = Effect.fnUntraced(function* (target: Located<"app">) {
  const app = yield* loadAppConfigEffect(target.relayId, target.id)
  if (!app) {
    return yield* ResourceNotFoundError.make({
      message: "App not found",
      resource: "app",
    })
  }
  return app
})

export const apps = {
  kind: "app",
  noun: instanceNouns.app,

  power: resourceVerb({
    doing: "Changing this App's power",
    permission: ({ action }) => instancePowerPermission(action),
    lock: { part: "power" },
    run: Effect.fnUntraced(function* (asker, target, { action }) {
      const relay = yield* relayOf(target)
      yield* savedApp(target)
      const app = yield* askRelay(
        relay,
        "instance.action",
        { action, id: target.id, kind: "app" },
        relayAppSchema.parse,
        asker
      )
      publishAppChange(relay.id, false)
      return { app, kind: "app" as const }
    }),
  }),

  // Deploys the saved configuration, a GitHub App its branch's newest, once
  // any deployment running ends: queued until then, joining any deploy
  // already asked for. Its log and the App's state follow it from there,
  // and Hearth records how it ends. It holds the App shared, beside its
  // build and everyday changes, so it returns at once.
  deploy: resourceVerb({
    doing: "Asking this App to deploy",
    permission: () => "instance.deploy",
    lock: "shared",
    run: Effect.fnUntraced(function* (asker, target, { noCache }) {
      const relay = yield* relayOf(target)
      yield* savedApp(target)
      yield* askAppDeploymentEffect({
        appId: target.id,
        ...(noCache && { noCache: true }),
        relayId: relay.id,
        trigger: "manual",
        userId: asker.person.id,
      })
      publishAppChange(relay.id, false)
      return { kind: "app" as const, queued: true as const }
    }),
  }),

  // Saves the App's limits and applies them to its running containers. A
  // removed memory or CPU limit applies when the App next deploys.
  limits: resourceVerb({
    doing: "Changing this App's limits",
    permission: () => "instance.limits.write",
    lock: { part: "config" },
    run: Effect.fnUntraced(function* (asker, target, input) {
      const limits = yield* asked(
        limitsSchema,
        input,
        "An App takes limits for each of its services"
      )
      const relay = yield* relayOf(target)
      const saved = yield* savedApp(target)
      // Before its Relay applies them: a limit its Kiln file sets is the
      // file's, and one refused only once applied would run until then.
      const held = saved.kilnFile
        ? heldByKilnFile(
            saved.config,
            { ...saved.config, ...limits },
            saved.kilnFile
          )
        : null
      if (held !== null && saved.kilnFile) {
        return yield* new KilnFileError({
          message: heldByKilnFileMessage(held, saved.kilnFile),
        })
      }
      // Saved once the Relay applies them, so limits it refuses aren't used
      // by the next deployment, and into the config saved by then, so other
      // edits made meanwhile stay.
      const app = yield* askRelay(
        relay,
        "instance.limits.write",
        { id: target.id, kind: "app", ...limits },
        relayAppSchema.parse,
        asker
      )
      yield* updateAppConfigEffect(relay.id, target.id, (config) => ({
        ...config,
        ...limits,
      }))
      publishAppChange(relay.id, false)
      return { app, kind: "app" as const }
    }),
  }),

  // Hearth keeps the name, so renaming doesn't need the Relay. It's
  // configuring the App, so it takes the permission that does.
  rename: resourceVerb({
    doing: "Renaming this App",
    permission: () => "app.manage",
    lock: { part: "name" },
    run: Effect.fnUntraced(function* (_asker, target, input) {
      const { name } = yield* asked(
        nameSchema,
        input,
        "An App's name can't be that"
      )
      const relay = yield* relayOf(target)
      yield* savedApp(target)
      yield* renameAppRecordEffect(relay.id, target.id, name)
      publishAppChange(relay.id, true)
      return { kind: "app" as const, name }
    }),
  }),

  // It has no final backup: what it keeps is on its volumes, which stay
  // unless named here, and those go once it's gone.
  delete: Effect.fnUntraced(function* (asker, target, input) {
    const relay = yield* relayOf(target)
    yield* requireRelayPermissionEffect({
      appId: target.id,
      permission: "app.delete",
      relayId: target.relayId,
      user: asker.person,
    })
    const app = yield* savedApp(target)
    yield* requireDeleteConfirmationEffect({
      confirmation: input.confirmation,
      name: app.name,
      password: input.password,
      user: asker.person,
    })
    if (input.volumeIds.length > 0) {
      yield* ownVolumes(asker, relay, target.id, input.volumeIds)
    }
    return { finalBackup: false, storageId: null, volumeIds: input.volumeIds }
  }),
} satisfies InstanceVerbs<"app">

// Deleting volumes with an App takes what deleting each alone does, and
// only volumes nothing else uses: one another App names or mounts stays.
const ownVolumes = Effect.fnUntraced(function* (
  asker: Asker,
  relay: PersistedRelay,
  appId: string,
  volumeIds: ReadonlyArray<string>
) {
  yield* requireRelayPermissionEffect({
    permission: "relay.configure",
    relayId: relay.id,
    user: asker.person,
  })
  const listing = yield* promiseEffect(() =>
    readRelayVolumes(relay, asker.subject)
  )
  if (!listing.protection.ready) {
    return yield* Effect.fail(
      new Error(
        "The Relay doesn't know yet which Apps use these volumes; delete them from Volumes once it does"
      )
    )
  }
  for (const volumeId of volumeIds) {
    const volume = listing.volumes.find(({ id }) => id === volumeId)
    if (!volume || !appOwnsVolume(volume, appId)) {
      return yield* Effect.fail(
        new Error(
          `${volume?.name ?? "A volume"} isn't this App's alone, so it can't be deleted with it`
        )
      )
    }
  }
})
