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
  type AccessPermission,
  type AppConfig,
  type AppPort,
  type RelayApp,
} from "@workspace/contracts"
import {
  stageRevision,
  recordRename,
  serviceFields,
} from "@/lib/configuration-revisions.server"
import { Effect } from "effect"
import { z } from "zod"

import { appPortId, appPortNames } from "@/components/network/ports"
import {
  InvalidRequestError,
  KilnFileError,
  ResourceNotFoundError,
} from "@/effect/errors"
import { appRunsComposeEffect } from "@/effect/app-deployments"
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
import {
  getAppConfigHandler,
  publishAppChange,
  updateAppConfigHandler,
} from "@/server/app-access"
import { readRelayVolumes } from "@/server/app-backups.server"
import type { AppPortChange } from "@/server/app-ports.server"

import {
  askRelay,
  asked,
  relayOf,
  resourceVerb,
  type InstancePort,
  type InstanceVerbs,
  type LimitsInput,
  type Located,
  type PortAddInput,
  type PortUpdateInput,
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

// Its ports are part of its configuration, and changed by whoever may
// configure it, as its Network page saves them.
const changingPorts = {
  doing: "Changing this App's ports",
  permission: (): AccessPermission => "app.manage",
  lock: { part: "config" },
} as const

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
      const revision = yield* stageRevision(
        asker,
        target,
        "limits",
        serviceFields(saved.config.serviceLimits),
        serviceFields(limits.serviceLimits),
        input.restore
      )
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
      yield* revision.confirm
      publishAppChange(relay.id, false)
      return {
        changed: revision.changed,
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
    run: Effect.fnUntraced(function* (asker, target, input) {
      const { name } = yield* asked(
        nameSchema,
        input,
        `An App's name is 1 to ${MAXIMUM_RESOURCE_NAME_LENGTH} characters`
      )
      const relay = yield* relayOf(target)
      const saved = yield* savedApp(target)
      const changed = yield* recordRename(
        asker,
        target,
        saved.name,
        name,
        input.restore,
        renameAppRecordEffect(relay.id, target.id, name)
      )
      publishAppChange(relay.id, true)
      return { changed, kind: "app" as const, name }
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
      instance: target,
      credentialId: input.credentialId,
      finalBackup: input.createBackup,
      headers: input.headers,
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

  // Those it publishes, as its Network page lists them, for whoever may
  // read it; a Compose App's are those its file publishes, as it runs now.
  // Each is open, or waits for its next deploy, as its Relay has the App:
  // one away leaves that unknown rather than the ports unread.
  ports: Effect.fnUntraced(function* (asker, target) {
    const read = yield* promiseEffect(() =>
      getAppConfigHandler(asker.person, {
        appId: target.id,
        relayId: target.relayId,
      })
    )
    const compose = yield* runsCompose(target.id, read.config)
    const live = yield* runningNow(asker, target)
    return {
      ports: compose
        ? (live?.containers ?? []).flatMap(({ ports }) =>
            ports.map((port) => appListed(port, "open"))
          )
        : read.config.ports.map((port, at) =>
            appListed(
              port,
              statusOf(live, port),
              appPortNames(read.config.ports)[at]
            )
          ),
    }
  }),

  // One port merged into the ports saved once the lane every change of its
  // configuration holds is held, through the save its Network page's
  // whole-list save uses, so a port someone else saved meanwhile is kept.
  // Its ports are published as saved when it next deploys.
  addPort: resourceVerb({
    ...changingPorts,
    run: Effect.fnUntraced(function* (asker, target, input) {
      const asked = yield* appPortAsked(input)
      return yield* savePort(asker, target, {
        kind: "add",
        port: {
          containerPort: input.internalPort,
          // Published on the port it listens on unless one is given, as
          // its Port form starts.
          hostPort: input.externalPort ?? input.internalPort,
          protocol: asked.protocol ?? "tcp",
        },
      })
    }),
  }),

  updatePort: resourceVerb({
    ...changingPorts,
    run: Effect.fnUntraced(function* (asker, target, input) {
      const { protocol } = yield* appPortAsked(input)
      if (
        input.internalPort === undefined &&
        input.externalPort === undefined &&
        protocol === undefined
      ) {
        return yield* new InvalidRequestError({
          message:
            "Say what to change of the port: its internal port, public port or protocol.",
        })
      }
      return yield* savePort(asker, target, {
        kind: "update",
        named: input.port,
        containerPort: input.internalPort,
        hostPort: input.externalPort,
        protocol,
      })
    }),
  }),

  removePort: resourceVerb({
    ...changingPorts,
    run: (asker, target, input) =>
      savePort(asker, target, { kind: "remove", named: input.port }),
  }),
} satisfies InstanceVerbs<"app">

// The App as its Relay runs it now, from its Relay's detailed listing.
const listedApp = (asker: Asker, relay: PersistedRelay, appId: string) =>
  askRelay(
    relay,
    "app.list",
    { requests: [{ id: appId, view: "detail" }] },
    (answer) =>
      z
        .array(z.object({ app: relayAppSchema.optional() }).loose())
        .parse(answer),
    asker
  ).pipe(Effect.map(([listed]) => listed?.app ?? null))

// Or none, when its Relay is away or doesn't say.
const runningNow = (asker: Asker, target: Located<"app">) =>
  relayOf(target).pipe(
    Effect.flatMap((relay) => listedApp(asker, relay, target.id)),
    Effect.orElseSucceed(() => null)
  )

// Whether it runs a Compose file, its own or its repository's, which
// publishes its ports itself.
const runsCompose = appRunsComposeEffect

// Open where it's published as saved; otherwise its next deploy publishes
// it, while it runs, as its Network page says.
const statusOf = (
  live: RelayApp | null,
  port: AppPort
): InstancePort["status"] => {
  if (live === null) return "unknown"
  const published = live.containers.some((container) =>
    container.ports.some(
      (other) =>
        other.hostPort === port.hostPort &&
        other.containerPort === port.containerPort &&
        other.protocol === port.protocol
    )
  )
  if (published) return "open"
  return live.containers.some(({ running }) => running)
    ? "pending-deploy"
    : "stopped"
}

const appListed = (
  port: AppPort,
  status: InstancePort["status"],
  // Its name among those saved with it, where another shares its public
  // port and protocol.
  id = appPortId(port)
): InstancePort => ({
  id,
  name: null,
  kind: "published",
  internalPort: port.containerPort,
  externalPort: port.hostPort,
  protocol: port.protocol,
  address: null,
  status,
})

// What an App's port takes of what every kind's is asked: no name, no
// reserved public port, and TCP or UDP.
const appPortAsked = (input: PortAddInput | PortUpdateInput) => {
  if (input.name !== undefined) {
    return Effect.fail(
      new InvalidRequestError({
        message: `An App's port has no name: it's named by its public port and protocol, as 8080-tcp`,
      })
    )
  }
  if (input.lease !== undefined) {
    return Effect.fail(
      new InvalidRequestError({
        message:
          "An App's public port isn't reserved: it's published on the one asked for",
      })
    )
  }
  if (input.protocol === "both") {
    return Effect.fail(
      new InvalidRequestError({
        message:
          "An App publishes a port over TCP or UDP: publish it once for each",
      })
    )
  }
  return Effect.succeed({ protocol: input.protocol })
}

// One port changed in what Hearth saved for it. A Compose App's ports are
// its file's, and what its Kiln file publishes is the file's, refused by
// the save as the page refuses it; one that would change nothing saves
// nothing.
const savePort = Effect.fnUntraced(function* (
  asker: Asker,
  target: Located<"app">,
  change: AppPortChange
) {
  const saved = yield* savedApp(target)
  if (yield* runsCompose(target.id, saved.config)) {
    return yield* new InvalidRequestError({
      message:
        "This App runs a Compose file, which publishes its ports itself: change them in the file",
    })
  }
  const { ports } = yield* promiseEffect(() =>
    updateAppConfigHandler(
      asker.person,
      { appId: target.id, config: {}, ports: change, relayId: target.relayId },
      asker.subject
    )
  )
  const changed = ports?.changed ?? false
  if (changed) publishAppChange(target.relayId, false)
  const port = ports?.port ?? null
  const live = port === null ? null : yield* runningNow(asker, target)
  return {
    kind: "app" as const,
    name: saved.name,
    port:
      port &&
      appListed(
        port,
        statusOf(live, port),
        ports ? appPortNames(ports.ports)[ports.ports.indexOf(port)] : undefined
      ),
    deployRequired: changed,
    changed,
  }
})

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
  const live = yield* listedApp(asker, relay, target.id)
  const running = [
    ...new Set((live?.containers ?? []).map(({ service }) => service)),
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
