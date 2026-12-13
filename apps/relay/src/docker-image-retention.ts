/**
 * Which images on the host Kiln may remove, and why: the rules every image
 * cleanup follows, whether a pass, an App's deployment finishing, or a
 * person asking (docker-cleanup.ts). An image any container uses, even a
 * stopped one or a person's own, is never removed.
 */
import { Result } from "effect"

import type {
  DockerContainerSummary,
  DockerImageSummary,
} from "./docker-engine.js"
import { parseImageReference } from "./docker-reference.js"
import type {
  RelayAppDeploymentImage,
  RelayDockerImageRecord,
} from "./effect/state.js"
import { currentId, physicalKey } from "./instance-keys.js"
import { kilnComponent, type KilnComponent } from "./update-container.js"

/** The label on images an App's Dockerfile builds (apps.ts). */
export const APP_IMAGE_LABEL = "kiln.app.id"
/** How many of an App's newest successful deployments keep their images. */
export const KEPT_APP_DEPLOYMENTS = 2
// How long a build stays, so a failed deployment's can be looked into.
const BUILD_GRACE_MS = 24 * 60 * 60_000

export interface ImageFacts {
  readonly containers: ReadonlyArray<DockerContainerSummary>
  /** Successful deployments and failed builds. */
  readonly deployments: ReadonlyArray<RelayAppDeploymentImage>
  /** The image the desktop runs, by ID: a Mac has to wait to get it back. */
  readonly desktopImageId: string | null
  readonly images: ReadonlyArray<DockerImageSummary>
  readonly now: number
  /** Whether a container is one of this Relay's Apps'. */
  readonly ownsApp: (container: DockerContainerSummary) => string | null
  /**
   * Hearth and Relay images this Relay's updates named, by ID or digest,
   * and those of them to keep: a running update's, and each component's
   * from before its latest successful update.
   */
  readonly kilnUpdates: {
    readonly kept: ReadonlySet<string>
    readonly named: ReadonlySet<string>
  }
  /** The images Kiln's containers ran, and when one last did. */
  readonly records: ReadonlyArray<RelayDockerImageRecord>
}

export interface RetentionRules {
  /** How long an image no Kiln container uses stays. */
  readonly unusedGraceMs: number
  /** Whether Hearth's and the Relay's old images may go: not mid-update. */
  readonly kilnImages: boolean
  /** Whether unused images Kiln never ran go too, as a person may ask. */
  readonly unknownImages: boolean
  readonly retention?: Readonly<Record<string, number>>
}

/**
 * - `app`: a build for one of this Relay's Apps that none of its newest
 *   successful deployments runs, or an expired failed build.
 * - `kiln`: an old Hearth or Relay image no tag names, but the one each ran
 *   before its latest update.
 * - `unused`: one Kiln's containers ran, and none has for the grace.
 * - `unknown`: one no Kiln container ran, removed only when asked.
 */
export type ImageRemovalKind = "app" | "kiln" | "unknown" | "unused"

export interface ImageRemoval {
  readonly image: DockerImageSummary
  readonly kind: ImageRemovalKind
  /** Remove these owned references individually, never unrelated aliases. */
  readonly tags?: ReadonlyArray<string>
  readonly untagOnly?: boolean
  /** The App a build was for. */
  readonly appId: string | null
}

// Some daemons list one row per tag. Decide ownership and retention once
// per image, with the complete set of aliases visible.
export function distinctImages(images: ReadonlyArray<DockerImageSummary>) {
  const byId = new Map<string, DockerImageSummary>()
  for (const image of images) {
    const other = byId.get(image.Id)
    byId.set(
      image.Id,
      other
        ? {
            ...image,
            RepoTags: [
              ...new Set([
                ...(other.RepoTags ?? []),
                ...(image.RepoTags ?? []),
              ]),
            ],
            RepoDigests: [
              ...new Set([
                ...(other.RepoDigests ?? []),
                ...(image.RepoDigests ?? []),
              ]),
            ],
          }
        : image
    )
  }
  return [...byId.values()]
}

export function removableImages(
  facts: ImageFacts,
  rules: RetentionRules
): Array<ImageRemoval> {
  const used = new Set(
    facts.containers.flatMap((container) => container.ImageID ?? [])
  )
  const retained = keptDeployments(
    facts.deployments,
    facts.now,
    rules.retention
  )
  const kept = new Set<string>()
  const superseded = new Set<string>()
  for (const record of facts.deployments) {
    if (retained.has(deploymentKey(record))) kept.add(record.imageId)
    else superseded.add(buildKey(record))
  }
  // A cache hit inherits the old image's creation time. The deployment tag
  // itself carries the UTC start time, including before the build is recorded.
  const expiredBefore = new Date(facts.now - BUILD_GRACE_MS)
    .toISOString()
    .replace(/[-:T]/gu, "")
    .slice(0, 14)
  const usedTags = new Set(facts.containers.map((c) => c.Image))
  // An App this Relay deployed, runs, or built for, even one whose first
  // deployment failed.
  const apps = new Set([
    ...facts.deployments.map((record) => record.appId),
    ...facts.containers.flatMap((container) => facts.ownsApp(container) ?? []),
    ...facts.records.flatMap((record) =>
      record.owner.startsWith("app:") ? [record.owner.slice("app:".length)] : []
    ),
  ])
  const lastUsed = new Map(
    facts.records.map((record) => [record.imageId, record.lastUsedAt])
  )
  const legacy = legacyBuilds(facts, apps, lastUsed, rules.retention)
  const removals: Array<ImageRemoval> = []
  const oldKiln = new Map<KilnComponent, Array<DockerImageSummary>>()
  for (const image of facts.images) {
    const protectedImage = used.has(image.Id) || kept.has(image.Id)
    if (image.Id === facts.desktopImageId) continue
    const labels = image.Labels ?? {}
    const component = kilnComponent(labels["io.kiln.component"])
    if (component) {
      if (protectedImage) continue
      // Only one this Relay's updates named or its containers ran: another
      // installation on the host keeps its own. One a tag still names may
      // be pinned somewhere; it stays.
      const own =
        lastUsed.has(image.Id) || matches(image, facts.kilnUpdates.named)
      if (own && !tagged(image)) {
        oldKiln.set(component, [...(oldKiln.get(component) ?? []), image])
      }
      continue
    }
    const appId = labels[APP_IMAGE_LABEL]
      ? currentId(labels[APP_IMAGE_LABEL])
      : undefined
    if (appId) {
      // Even a first build can be visible before it has an owner record.
      // Never let it fall through to manual unknown-image removal.
      if (!apps.has(appId) || legacy.has(image.Id)) continue
      const built = Math.max(
        (image.Created ?? 0) * 1000,
        lastUsed.get(image.Id) ?? 0
      )
      const stale = facts.now - built >= BUILD_GRACE_MS
      const tags = (image.RepoTags ?? []).filter(
        (tag) => tag !== "<none>:<none>"
      )
      const owned = appBuildTags(image, appId).filter((tag) => {
        const deploymentId = tag.split(":")[1]!
        return (
          !usedTags.has(tag) &&
          !retained.has(deploymentKey({ appId, deploymentId })) &&
          (superseded.has(
            buildKey({ appId, deploymentId, imageId: image.Id })
          ) ||
            deploymentId < expiredBefore)
        )
      })
      if (owned.length > 0 && (!protectedImage || owned.length < tags.length)) {
        removals.push({
          appId,
          image,
          kind: "app",
          tags: owned,
          untagOnly: owned.length < tags.length,
        })
      } else if (!protectedImage && !tags.length && stale) {
        removals.push({ appId, image, kind: "app" })
      }
      continue
    }
    if (protectedImage) continue
    const last = lastUsed.get(image.Id)
    if (last !== undefined) {
      if (facts.now - last >= rules.unusedGraceMs) {
        removals.push({ appId: null, image, kind: "unused" })
      }
      continue
    }
    if (rules.unknownImages) {
      removals.push({ appId: null, image, kind: "unknown" })
    }
  }
  if (rules.kilnImages) {
    // Components whose kept image is on the host, even one a tag or a
    // container keeps anyway.
    const recorded = new Set(
      facts.images.flatMap((image) => {
        const component = kilnComponent(image.Labels?.["io.kiln.component"])
        return component && matches(image, facts.kilnUpdates.kept)
          ? [component]
          : []
      })
    )
    for (const [component, candidates] of oldKiln) {
      // Without a record of the image before the latest update, the newest
      // stands in for it.
      const keep = new Set(
        (recorded.has(component)
          ? candidates.filter((image) => matches(image, facts.kilnUpdates.kept))
          : [
              candidates.reduce((newest, image) =>
                (image.Created ?? 0) > (newest.Created ?? 0) ? image : newest
              ),
            ]
        ).map((image) => image.Id)
      )
      for (const image of candidates) {
        if (!keep.has(image.Id)) {
          removals.push({ appId: null, image, kind: "kiln" })
        }
      }
    }
  }
  return removals
}

/** Only the exact names the Dockerfile builder assigns. */
export function appBuildTags(image: DockerImageSummary, appId: string) {
  const prefix = `kiln-app-${physicalKey(appId)}:`
  return (image.RepoTags ?? []).filter(
    (tag) =>
      tag.startsWith(prefix) && /^\d{14}$/u.test(tag.slice(prefix.length))
  )
}

function deploymentKey(
  record: Pick<RelayAppDeploymentImage, "appId" | "deploymentId">
) {
  return `${record.appId}/${record.deploymentId}`
}

function buildKey(
  record: Pick<RelayAppDeploymentImage, "appId" | "deploymentId" | "imageId">
) {
  return `${deploymentKey(record)}/${record.imageId}`
}

// Keep all services in a deployment together. A failed build gets its own
// slot for a day and never displaces a successful release.
export function keptDeployments(
  deployments: ReadonlyArray<RelayAppDeploymentImage>,
  now: number,
  retention: Readonly<Record<string, number>> = {}
): Set<string> {
  const kept = new Set<string>()
  const failed = new Set<string>()
  const counts = new Map<string, number>()
  for (const record of [...deployments].sort(
    (a, b) =>
      b.finishedAt - a.finishedAt ||
      b.deploymentId.localeCompare(a.deploymentId)
  )) {
    const key = deploymentKey(record)
    if (kept.has(key)) continue
    const id = record.appId
    if (record.failed) {
      if (failed.has(id) || now - record.finishedAt >= BUILD_GRACE_MS) continue
      failed.add(id)
    } else {
      const count = counts.get(id) ?? 0
      if (count >= (retention[id] ?? KEPT_APP_DEPLOYMENTS)) continue
      counts.set(id, count + 1)
    }
    kept.add(key)
  }
  return kept
}

// Builds from before Relays recorded builds and deployments' images: for
// an App with no deployment record yet, its newest few unrecorded builds
// stand in for its newest deployments'.
function legacyBuilds(
  facts: ImageFacts,
  apps: ReadonlySet<string>,
  recordedImages: ReadonlyMap<string, number>,
  retention: Readonly<Record<string, number>> = {}
) {
  const recorded = new Set(facts.deployments.map((record) => record.appId))
  const builds = new Map<string, Array<DockerImageSummary>>()
  for (const image of facts.images) {
    const label = image.Labels?.[APP_IMAGE_LABEL]
    const appId = label ? currentId(label) : undefined
    if (!appId || !apps.has(appId) || recorded.has(appId)) continue
    if (recordedImages.has(image.Id)) continue
    builds.set(appId, [...(builds.get(appId) ?? []), image])
  }
  return new Set(
    [...builds].flatMap(([id, images]) =>
      images
        .sort((left, right) => (right.Created ?? 0) - (left.Created ?? 0))
        .slice(0, retention[id] ?? KEPT_APP_DEPLOYMENTS)
        .map((image) => image.Id)
    )
  )
}

// Whether one of `references` names the image, by its ID or a digest it
// was pulled as.
function matches(
  image: DockerImageSummary,
  references: ReadonlySet<string>
): boolean {
  return (
    references.has(image.Id) ||
    (image.RepoDigests ?? []).some((digest) => references.has(digest))
  )
}

function tagged(image: DockerImageSummary): boolean {
  // Only a digest without a tag can be ignored. Keep unrecognized
  // references and bare names (implicit :latest) on the safe side.
  return (image.RepoTags ?? []).some((reference) => {
    if (reference === "<none>:<none>") return false
    const parsed = Result.try(() => parseImageReference(reference))
    return (
      Result.isFailure(parsed) ||
      parsed.success.digest === undefined ||
      parsed.success.tag !== undefined
    )
  })
}

/** What removing an image would free, leaving out layers others share. */
export function imageOwnBytes(image: DockerImageSummary): number {
  return Math.max(0, (image.Size ?? 0) - Math.max(0, image.SharedSize ?? 0))
}
