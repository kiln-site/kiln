import {
  APP_SERVICE,
  MAXIMUM_RESOURCE_NAME_LENGTH,
  appNameSchema,
  appServiceNameSchema,
  appServiceLimitsSchema,
  instanceNouns,
  instancePowerPermission,
  relayAppSchema,
  serviceResourceLimitsSchema,
  type AppConfig,
} from "@workspace/contracts"
import { Effect } from "effect"
import { z } from "zod"

import {
  InvalidRequestError,
  KilnFileError,
  ResourceNotFoundError,
} from "@/effect/errors"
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
  type LimitsInput,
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
      const { name } = yield* savedApp(target)
      const app = yield* askRelay(
        relay,
        "instance.action",
        { action, id: target.id, kind: "app" },
        relayAppSchema.parse,
        asker
      )
      publishAppChange(relay.id, false)
      return { app, kind: "app" as const, name }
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
      const { name } = yield* savedApp(target)
      yield* askAppDeploymentEffect({
        appId: target.id,
        ...(noCache && { noCache: true }),
        relayId: relay.id,
        subject: asker.subject,
        trigger: "manual",
        userId: asker.person.id,
      })
      publishAppChange(relay.id, false)
      return { kind: "app" as const, name, queued: true as const }
    }),
  }),

  // Saves the App's limits and applies them to its running containers. A
  // removed memory or CPU limit applies when the App next deploys. A page
  // sends every service's; one service's patch (`service`, `limits`) is
  // merged into what Hearth saved for it, under the lane every change of
  // its limits holds, so changes to different limits never undo each other.
  limits: resourceVerb({
    doing: "Changing this App's limits",
    permission: () => "instance.limits.write",
    lock: { part: "config" },
    run: Effect.fnUntraced(function* (asker, target, input) {
      const relay = yield* relayOf(target)
      const saved = yield* savedApp(target)
      const limits =
        input.serviceLimits !== undefined
          ? yield* asked(
              limitsSchema,
              input,
              "An App takes limits for each of its services"
            )
          : yield* servicePatch(asker, relay, target, saved.config, input)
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
      yield* updateAppConfigEffect(
        relay.id,
        target.id,
        (config) => ({ ...config, ...limits }),
        asker.subject
      )
      publishAppChange(relay.id, false)
      return {
        app,
        kind: "app" as const,
        name: saved.name,
        serviceLimits: limits.serviceLimits,
      }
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
        `An App's name is 1 to ${MAXIMUM_RESOURCE_NAME_LENGTH} characters`
      )
      const relay = yield* relayOf(target)
      yield* savedApp(target)
      yield* renameAppRecordEffect(relay.id, target.id, name)
      publishAppChange(relay.id, true)
      return { kind: "app" as const, name }
    }),
  }),

  // It has no final backup: what it keeps is on its volumes, which stay
  // unless named here, and those go once it's gone. One asked for is
  // refused, rather than the deletion going on without it.
  delete: Effect.fnUntraced(function* (asker, target, input) {
    if (input.createBackup) {
      return yield* new InvalidRequestError({
        message:
          "An App has no final backup: what it keeps is on its volumes, which stay unless they're deleted with it. Delete it without a final backup.",
      })
    }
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

const servicePatchSchema = z.object({
  service: appServiceNameSchema.optional(),
  limits: serviceResourceLimitsSchema.partial().strict(),
})

// One service's limits merged into what Hearth saved for it, as every
// service's. Which service is said, as only it knows its services: those
// running, or before its first deploy those limited already, or the one
// service anything but Compose runs.
const servicePatch = Effect.fnUntraced(function* (
  asker: Asker,
  relay: PersistedRelay,
  target: Located<"app">,
  config: AppConfig,
  input: LimitsInput
) {
  const { limits, service } = yield* asked(
    servicePatchSchema,
    input,
    "An App's services take memory and CPU limits, not disk"
  )
  const [listed] = yield* askRelay(
    relay,
    "app.list",
    { requests: [{ id: target.id, view: "detail" }] },
    (answer) =>
      z
        .array(z.object({ app: relayAppSchema.optional() }).loose())
        .parse(answer),
    asker
  )
  const running = [
    ...new Set((listed?.app?.containers ?? []).map(({ service }) => service)),
  ]
  const services =
    running.length > 0
      ? running
      : Object.keys(config.serviceLimits).length > 0
        ? Object.keys(config.serviceLimits)
        : config.sourceType === "compose"
          ? []
          : [APP_SERVICE]
  const named = service ?? (services.length === 1 ? services[0] : undefined)
  if (named === undefined || !services.includes(named)) {
    return yield* new InvalidRequestError({
      message:
        services.length === 0
          ? "This App runs no services yet; deploy it first"
          : `Name one of this App's services: ${services.join(", ")}`,
    })
  }
  const current = config.serviceLimits[named]
  return {
    serviceLimits: {
      ...config.serviceLimits,
      [named]: {
        cpuMillis:
          limits.cpuMillis === undefined
            ? (current?.cpuMillis ?? null)
            : limits.cpuMillis,
        memoryBytes:
          limits.memoryBytes === undefined
            ? (current?.memoryBytes ?? null)
            : limits.memoryBytes,
      },
    },
  }
})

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
