import {
  appFileRootId,
  type IconImageContentType,
  primaryWebRoute,
  relayIconMaxBytes,
  relayInstanceWebRouteStateSchema,
  relayIconReadResultSchema,
  sniffIconImage,
  scopeType,
} from "@workspace/contracts"
import { logException } from "@workspace/telemetry"
import { Cause, Clock, Effect, Fiber, Schedule } from "effect"

import { loadPrimaryAddressEffect } from "@/effect/primary-addresses"
import {
  listDetectionsEffect,
  listLinkedIconsEffect,
  saveIconEffect,
  removeIconsEffect,
  shownIconDigestEffect,
  touchDetectedIconEffect,
} from "@/effect/icons"
import { listAppRecordsEffect } from "@/effect/managed-apps"
import { promiseEffect } from "@/effect/promise"
import { forkAppWorker } from "@/effect/runtime"
import {
  exclusive,
  instanceGroupKey,
  partKey,
  resourceKey,
  workspaceKey,
} from "@/operations/lanes"
import { inLanes } from "@/operations/operation"
import { fetchPublicHttps } from "@/lib/public-https.server"
import {
  SERVER_ICON_PATH,
  isInstanceIcon,
  type IconOrigin,
  type IconSubject,
  type InstanceIconSubject,
} from "@/lib/icons"
import { publishRealtimeChange } from "@/lib/realtime-source.server"
import {
  relayConnected,
  relayConnectionInstances,
  relayRpc,
} from "@/lib/relay-connection"
import {
  listPersistedRelaysEffect,
  type PersistedRelay,
} from "@/lib/relay-registry"
import {
  conventionalIcons,
  rankSiteIcons,
  readManifestIcons,
  readSitePage,
} from "@/lib/site-icons"

// A custom icon copied from a game server's or app's file follows that
// file: each sweep reads it again when it changed, so replacing the file
// replaces the icon.
//
// Hearth also looks for icons nobody chose: a game server's `server-icon.png`,
// where Minecraft keeps it, and the largest icon an app's site has, named
// by its pages or manifest or kept where sites keep them, trying its
// domains, its primary one first. Game servers are looked
// at every few minutes, since reading one unchanged file is cheap; sites
// a few times a day, and whenever someone asks.

const sweepInterval = "5 minutes"
const siteCheckIntervalMs = 6 * 60 * 60_000
const relayReadTimeoutMs = 15_000
const SITE_PAGE_MAX_BYTES = 512 * 1024
const SITE_MANIFEST_MAX_BYTES = 128 * 1024
// Icons a site might have are tried this many at a time, each briefly.
const SITE_PROBE_BATCH = 4
const SITE_PROBE_TIMEOUT_MS = 5_000
// How many of an app's domains to look at before giving up.
const SITE_ROUTE_ATTEMPTS = 3

declare global {
  var kilnIconDetector: Fiber.Fiber<void> | undefined
}

/** Tells everyone who may see it that a subject's shown icon changed. */
export function publishIconChange(subject: IconSubject): void {
  publishRealtimeChange({
    audience: isInstanceIcon(subject)
      ? { kind: "relays", relayIds: [subject.relayId] }
      : { kind: "authenticated" },
    topics: ["icons"],
    type: "hearth.invalidate",
  })
}

/**
 * Reads an image for an icon from a Relay: a file under a game server's or
 * app's files, or one inside an app service's container. Null when nothing
 * is at the path.
 */
export const readRelayIconEffect = Effect.fn("Icons.readRelay")(function* (
  relay: PersistedRelay,
  input:
    | { readonly instanceId: string; readonly path: string }
    | {
        readonly appId: string
        readonly path: string
        readonly service: string
      },
  subject?: string
) {
  if (!relayConnected(relay.id)) {
    return yield* Effect.fail(new Error("The Relay is offline"))
  }
  const result = relayIconReadResultSchema.parse(
    yield* promiseEffect(() =>
      relayRpc(relay, "instance.icon.read", input, relayReadTimeoutMs, subject)
    )
  )
  if (!result) return null
  const bytes = Buffer.from(result.contentBase64, "base64")
  const contentType = sniffIconImage(bytes)
  if (!contentType) {
    return yield* Effect.fail(new Error("That file isn't an image"))
  }
  return {
    bytes,
    contentType,
    version: `${result.modifiedAt}:${result.size}`,
  }
})

/** Looks at a game server's `server-icon.png`, unless it's unchanged. */
const detectServerIconEffect = Effect.fn("Icons.detectServer")(function* (
  relay: PersistedRelay,
  serverId: string,
  previousVersion: string | null
) {
  const subject: InstanceIconSubject = {
    kind: "server",
    relayId: relay.id,
    id: serverId,
  }
  const icon = yield* readRelayIconEffect(relay, {
    instanceId: serverId,
    path: SERVER_ICON_PATH,
  })
  if (icon && icon.version === previousVersion) {
    yield* touchDetectedIconEffect(subject)
    return false
  }
  return yield* saveIconEffect(subject, "detected", {
    contentType: icon?.contentType ?? null,
    image: icon?.bytes ?? null,
    origin: icon ? { type: "file", path: SERVER_ICON_PATH } : null,
    originVersion: icon?.version ?? null,
  })
})

interface SiteIcon {
  readonly bytes: Buffer
  readonly contentType: IconImageContentType
  readonly url: string
}

/** The largest icon a site has: one it names, or one where sites keep them. */
const findSiteIconEffect = Effect.fn("Icons.findSiteIcon")(function* (
  pageUrl: URL
): Effect.fn.Return<SiteIcon | null> {
  const page = yield* promiseEffect(() =>
    fetchPublicHttps(pageUrl, {
      accept: "text/html,application/xhtml+xml",
      maxBytes: SITE_PAGE_MAX_BYTES,
      // Icons are named in the page's head.
      truncate: true,
    })
  ).pipe(Effect.option)
  const named =
    page._tag === "Some" && page.value.contentType?.includes("html") !== false
      ? readSitePage(page.value.body.toString("utf8"), page.value.url.href)
      : { icons: [], manifestUrl: null }
  const manifest = named.manifestUrl
    ? yield* promiseEffect(() =>
        fetchPublicHttps(named.manifestUrl ?? "", {
          accept: "application/manifest+json,application/json",
          maxBytes: SITE_MANIFEST_MAX_BYTES,
          timeoutMs: SITE_PROBE_TIMEOUT_MS,
        })
      ).pipe(
        Effect.flatMap((response) =>
          Effect.try(
            () => JSON.parse(response.body.toString("utf8")) as unknown
          )
        ),
        Effect.map((json) => readManifestIcons(json, named.manifestUrl ?? "")),
        Effect.orElseSucceed(() => [])
      )
    : []
  const candidates = rankSiteIcons([
    ...named.icons,
    ...manifest,
    ...conventionalIcons(
      page._tag === "Some" ? page.value.url.href : pageUrl.href
    ),
  ])
  // A few at a time, largest first; most guessed spots don't exist, so the
  // first batch with an image settles it.
  for (let start = 0; start < candidates.length; start += SITE_PROBE_BATCH) {
    const batch = candidates.slice(start, start + SITE_PROBE_BATCH)
    const images = yield* Effect.forEach(
      batch,
      (candidate) =>
        promiseEffect(() =>
          fetchPublicHttps(candidate.url, {
            accept: "image/*",
            maxBytes: relayIconMaxBytes,
            timeoutMs: SITE_PROBE_TIMEOUT_MS,
          })
        ).pipe(
          Effect.map((image) => {
            const contentType = sniffIconImage(image.body)
            return contentType
              ? { bytes: image.body, contentType, url: candidate.url }
              : null
          }),
          Effect.orElseSucceed(() => null)
        ),
      { concurrency: SITE_PROBE_BATCH }
    )
    const found = images.find((image) => image !== null)
    if (found) return found
  }
  return null
})

/**
 * Looks for an app's icon on its domains, its primary one first, then in
 * the order its web routes list them, until one has an icon.
 */
const detectAppIconEffect = Effect.fn("Icons.detectApp")(function* (
  relay: PersistedRelay,
  appId: string
) {
  const subject: InstanceIconSubject = {
    kind: "app",
    relayId: relay.id,
    id: appId,
  }
  const state = relayInstanceWebRouteStateSchema.parse(
    yield* promiseEffect(() =>
      relayRpc(
        relay,
        "instance.network.routes.read",
        { id: appId, kind: "app" },
        relayReadTimeoutMs
      )
    )
  )
  const chosen = yield* loadPrimaryAddressEffect({ id: appId, type: "app" })
  // The primary route first; a redirect serves another site, not the app.
  const primary = primaryWebRoute(
    state.routes,
    chosen?.kind === "route" ? chosen.ref : null
  )
  const serving = state.routes.filter(
    (route) => !route.redirect && route !== primary
  )
  const sites = [
    ...new Map(
      (primary ? [primary, ...serving] : serving).map((route) => {
        const url = `https://${route.hostname}${route.path ?? "/"}`
        return [url, new URL(url)] as const
      })
    ).values(),
  ].slice(0, SITE_ROUTE_ATTEMPTS)
  let icon: SiteIcon | null = null
  for (const site of sites) {
    icon = yield* findSiteIconEffect(site)
    if (icon) break
  }
  return yield* saveIconEffect(subject, "detected", {
    contentType: icon?.contentType ?? null,
    image: icon?.bytes ?? null,
    origin: icon ? { type: "site", url: icon.url } : null,
    originVersion: sites[0]
      ? (sites[0].host + sites[0].pathname).slice(0, 64)
      : null,
  })
})

type LinkedFile = Extract<IconOrigin, { type: "file" }>

/**
 * The lane an icon change takes (docs/hearth-operations.md): its game
 * server's, App's or database's `#icon`, which a deletion of it waits for or
 * turns away; a person's own picture its own key, apart from their account.
 * Both are parts, so two changes to one icon wait for each other.
 */
export function iconLaneKey(subject: IconSubject): string {
  if (subject.kind === "user") {
    return partKey(`user-icon:${subject.id}`, "picture")
  }
  if (subject.kind === "group")
    return partKey(instanceGroupKey(subject.id), "icon")
  if (subject.kind === "workspace")
    return partKey(workspaceKey(subject.id), "icon")
  return partKey(
    resourceKey(scopeType(subject.kind), subject.relayId, subject.id),
    "icon"
  )
}

// Hearth's own icon work, in the icon's lane. Inside a person's icon change,
// which already holds it, it runs as part of that.
const inIconLane = <A, E, R>(
  subject: InstanceIconSubject,
  effect: Effect.Effect<A, E, R>
) =>
  inLanes(
    "icons.update",
    "Updating this icon",
    [exclusive(iconLaneKey(subject))],
    effect
  )

/**
 * Copies the file a custom icon follows, unless it's unchanged. A file
 * that's gone leaves the icon without an image, so the detected or default
 * one shows until the file is back; one that can't be read right now keeps
 * the last copy. `actor` reads with someone's own access, as when they
 * link the file.
 */
export const refreshLinkedIconEffect = Effect.fn("Icons.refreshLinked")(
  function* (
    relay: PersistedRelay,
    subject: InstanceIconSubject & { kind: "app" | "server" },
    origin: LinkedFile,
    previousVersion: string | null,
    actor?: string
  ) {
    const icon = yield* readRelayIconEffect(
      relay,
      subject.kind === "app" && origin.service
        ? { appId: subject.id, path: origin.path, service: origin.service }
        : {
            instanceId:
              subject.kind === "app" ? appFileRootId(subject.id) : subject.id,
            path: origin.path.replace(/^\/+/u, ""),
          },
      actor
    )
    if (icon && icon.version === previousVersion) return false
    return yield* saveIconEffect(subject, "custom", {
      contentType: icon?.contentType ?? null,
      image: icon?.bytes ?? null,
      origin,
      originVersion: icon?.version ?? null,
    })
  }
)

const refreshLinkedIconsEffect = Effect.fn("Icons.refreshLinkedRelay")(
  function* (relay: PersistedRelay, subjectId?: string) {
    const linked = yield* listLinkedIconsEffect(relay.id, subjectId)
    return yield* Effect.forEach(
      linked,
      (icon) => {
        const subject = { kind: icon.kind, relayId: relay.id, id: icon.id }
        // Read again once its turn comes: an icon removed or linked to
        // another file meanwhile isn't brought back.
        return inIconLane(
          subject,
          listLinkedIconsEffect(relay.id, icon.id).pipe(
            Effect.flatMap((current) => {
              const now = current.find(
                (candidate) =>
                  candidate.kind === icon.kind &&
                  candidate.origin.path === icon.origin.path &&
                  candidate.origin.service === icon.origin.service
              )
              return now
                ? refreshLinkedIconEffect(
                    relay,
                    subject,
                    now.origin,
                    now.originVersion
                  )
                : Effect.succeed(false)
            })
          )
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logDebug(
              "Linked icon refresh failed",
              Cause.pretty(cause)
            ).pipe(Effect.as(false))
          )
        )
      },
      { concurrency: 4 }
    )
  }
)

/** Looks for a game server's or app's icon now, as when someone asks. */
export const detectInstanceIconEffect = Effect.fn("Icons.detect")(function* (
  relay: PersistedRelay,
  subject: InstanceIconSubject
) {
  const detected =
    subject.kind === "server"
      ? yield* detectServerIconEffect(relay, subject.id, null)
      : subject.kind === "app"
        ? yield* detectAppIconEffect(relay, subject.id)
        : false
  // A custom icon that follows a file is read again too.
  const linked = yield* refreshLinkedIconsEffect(relay, subject.id)
  const changed = detected || linked.some(Boolean)
  if (changed) publishIconChange(subject)
  return changed
})

/**
 * Saves someone's chosen icon and answers the digest browsers show next,
 * so the one who chose it sees it without asking again.
 */
export const saveCustomIconEffect = Effect.fn("Icons.saveCustom")(function* (
  subject: IconSubject,
  input: Parameters<typeof saveIconEffect>[2]
) {
  yield* Effect.annotateCurrentSpan("kiln.icon.kind", subject.kind)
  const changed = yield* saveIconEffect(subject, "custom", input)
  if (changed) publishIconChange(subject)
  return yield* shownIconDigestEffect(subject)
})

/**
 * Removes someone's chosen icon. Only Hearth's copy goes; the file a linked
 * icon follows is never touched. A game server falls back to its
 * `server-icon.png`, so that's read again first, or a stale copy would
 * look as though removing did nothing.
 */
export const removeCustomIconEffect = Effect.fn("Icons.removeCustom")(
  function* (relay: PersistedRelay | null, subject: IconSubject) {
    yield* Effect.annotateCurrentSpan("kiln.icon.kind", subject.kind)
    const removed = yield* removeIconsEffect(subject, "custom")
    if (
      removed &&
      relay &&
      subject.kind === "server" &&
      relayConnected(relay.id)
    ) {
      yield* detectServerIconEffect(relay, subject.id, null).pipe(
        Effect.catchCause((cause) =>
          Effect.logDebug(
            "Server icon recheck failed",
            Cause.pretty(cause)
          ).pipe(Effect.as(false))
        )
      )
    }
    if (removed) publishIconChange(subject)
    return yield* shownIconDigestEffect(subject)
  }
)

const detectRelayIconsEffect = Effect.fn("Icons.detectRelay")(function* (
  relay: PersistedRelay
) {
  const now = yield* Clock.currentTimeMillis
  const servers = (relayConnectionInstances(relay.id) ?? []).filter(
    (instance) => !instance.provisioning
  )
  const serverDetections = yield* listDetectionsEffect("server", relay.id)
  const appDetections = yield* listDetectionsEffect("app", relay.id)
  const apps = (yield* listAppRecordsEffect()).filter(
    (app) =>
      app.relayId === relay.id &&
      now - (appDetections.get(app.appId)?.checkedAt ?? 0) >=
        siteCheckIntervalMs
  )
  // Each in its icon's lane, and only if what it's for is still there once
  // its turn comes, so a sweep that waited behind a deletion leaves nothing.
  const changes = yield* Effect.forEach(
    [
      ...servers.map((server) =>
        inIconLane(
          { kind: "server", relayId: relay.id, id: server.id },
          Effect.suspend(() =>
            (relayConnectionInstances(relay.id) ?? []).some(
              (instance) => instance.id === server.id
            )
              ? detectServerIconEffect(
                  relay,
                  server.id,
                  serverDetections.get(server.id)?.originVersion ?? null
                )
              : Effect.succeed(false)
          )
        )
      ),
      ...apps.map((app) =>
        inIconLane(
          { kind: "app", relayId: relay.id, id: app.appId },
          listAppRecordsEffect().pipe(
            Effect.flatMap((records) =>
              records.some((record) => record.appId === app.appId)
                ? detectAppIconEffect(relay, app.appId)
                : Effect.succeed(false)
            )
          )
        )
      ),
    ].map((detection) =>
      detection.pipe(
        // One that fails is looked at again next time.
        Effect.catchCause((cause) =>
          Effect.logDebug("Icon detection failed", Cause.pretty(cause)).pipe(
            Effect.as(false)
          )
        )
      )
    ),
    (detection) => detection,
    { concurrency: 4 }
  )
  const linked = yield* refreshLinkedIconsEffect(relay)
  if (changes.some(Boolean) || linked.some(Boolean)) {
    publishRealtimeChange({
      audience: { kind: "relays", relayIds: [relay.id] },
      topics: ["icons"],
      type: "hearth.invalidate",
    })
  }
})

export function startIconDetection(): void {
  const sweep = Effect.gen(function* () {
    for (const relay of yield* listPersistedRelaysEffect()) {
      if (!relay.enabled || !relayConnected(relay.id)) continue
      yield* detectRelayIconsEffect(relay).pipe(
        Effect.catchCause((cause) =>
          logException(Cause.squash(cause), {
            operation: "Icons.detectRelay",
            attributes: { "relay.id": relay.id },
          })
        )
      )
    }
  }).pipe(
    Effect.catchCause((cause) =>
      logException(Cause.squash(cause), { operation: "Icons.sweep" })
    )
  )
  // The first sweep waits a little, so Relays have connected.
  globalThis.kilnIconDetector ??= forkAppWorker(
    Effect.sleep("30 seconds").pipe(
      Effect.andThen(sweep.pipe(Effect.repeat(Schedule.spaced(sweepInterval)))),
      Effect.asVoid
    )
  )
}

export function stopIconDetection(): Promise<void> {
  const detector = globalThis.kilnIconDetector
  globalThis.kilnIconDetector = undefined
  return detector
    ? Effect.runPromise(Fiber.interrupt(detector))
    : Promise.resolve()
}

if (import.meta.hot) import.meta.hot.dispose(() => stopIconDetection())
