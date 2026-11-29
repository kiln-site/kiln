import { createHash } from "node:crypto"

import {
  APP_SERVICE,
  KILN_FILE_MAX_BYTES,
  KILN_MOUNTED_FILE_MAX_BYTES,
  appBrickPublishes,
  appEnvironmentVariables,
  appEnvironmentWith,
  kilnFileNames,
  readKilnFile,
  type AppConfig,
  type BrickInputValue,
  type KilnFile,
  type KilnInstall,
  type KilnInstalledDomain,
} from "@workspace/contracts"
import { Effect } from "effect"
import { parseDocument } from "yaml"

import {
  getGitHubFileEffect,
  listGitHubTopFilesEffect,
} from "@/effect/github-api"
import type { AppBrickRecord } from "@/effect/managed-apps"
import {
  brickVolumeMounts,
  kilnVolumes,
  type BrickVolume,
} from "@/server/app-brick-volumes.server"

// The Kiln file in an App's repository: reading it at a branch or a commit,
// and what it makes of the App's configuration. Hearth reads it, since Hearth
// keeps the configuration; a Relay only ever builds what that says.

/** A repository's Kiln file, read, or what is wrong with it. */
export type RepositoryKilnFile = { path: string } & (
  | { file: KilnFile }
  | { problem: string }
)

function documentOf(path: string, text: string): unknown {
  if (path.endsWith(".json")) return JSON.parse(text)
  const document = parseDocument(text, { prettyErrors: true, uniqueKeys: true })
  const [error] = document.errors
  if (error) throw new Error(error.message)
  return document.toJS({ maxAliasCount: 20 })
}

/** The Kiln file at a path of a repository, at a branch or commit. */
export const readKilnFileAtEffect = Effect.fn("KilnFile.readAt")(function* (
  token: string,
  repository: string,
  path: string,
  ref: string
) {
  const text = yield* getGitHubFileEffect(
    token,
    repository,
    path,
    ref,
    KILN_FILE_MAX_BYTES
  )
  const document = yield* Effect.try({
    try: () => documentOf(path, text),
    catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
  }).pipe(Effect.result)
  if (document._tag === "Failure") {
    return { path, problem: document.failure } satisfies RepositoryKilnFile
  }
  return {
    path,
    ...readKilnFile(document.success, { fullName: repository }),
  } satisfies RepositoryKilnFile
})

/**
 * A repository's Kiln file at a branch or commit: null when it has none.
 * It is looked for at the top, under any of the names one goes by.
 */
export const readRepositoryKilnFileEffect = Effect.fn("KilnFile.read")(
  function* (token: string, repository: string, ref: string) {
    const top = yield* listGitHubTopFilesEffect(token, repository, ref)
    const [path, another] = kilnFileNames.filter((name) => top.includes(name))
    if (path === undefined) return null
    if (another !== undefined) {
      return {
        path,
        problem: `This repository has both ${path} and ${another}. Keep one.`,
      } satisfies RepositoryKilnFile
    }
    return yield* readKilnFileAtEffect(token, repository, path, ref)
  }
)

/** The files a Kiln file mounts, each with what it holds at that commit. */
export const readKilnMountedFilesEffect = Effect.fn("KilnFile.mounted")(
  function* (
    token: string,
    repository: string,
    ref: string,
    files: KilnInstall["files"]
  ) {
    return yield* Effect.forEach(files, (file) =>
      "content" in file
        ? Effect.succeed({ content: file.content, path: file.path })
        : getGitHubFileEffect(
            token,
            repository,
            file.from,
            ref,
            KILN_MOUNTED_FILE_MAX_BYTES
          ).pipe(
            Effect.mapError(
              (cause) =>
                new Error(
                  `deploy.files: ${file.from} couldn't be read from the repository (${cause.message})`
                )
            ),
            Effect.map((content) => ({ content, path: file.path }))
          )
    )
  }
)

/** A route as a Kiln file knows one: its hostname, and its path if any. */
export const kilnRouteKey = (route: {
  hostname: string
  path?: string | null | undefined
}) => `${route.hostname}${route.path ?? ""}`

// A mount's ID, the same for the same App and path whenever it is made.
const fileMountId = (appId: string, path: string) =>
  createHash("sha1")
    .update(`kiln.file\n${appId}\n${path}`)
    .digest("hex")
    .slice(0, 16)

const limitFields = (limit: KilnInstall["limits"][string]) => [
  ...(limit.cpuMillis === undefined ? [] : (["cpu"] as const)),
  ...(limit.memoryBytes === undefined ? [] : (["memory"] as const)),
]

/** What a Kiln file makes of an App's configuration. */
export interface KilnConfiguration {
  /**
   * What it changed, a line each, for whoever reads the deployment. Names
   * only: never a value, which may be a secret.
   */
  changes: Array<string>
  config: AppConfig
  record: AppBrickRecord
  /** The volumes its folders need that the App doesn't mount yet. */
  volumes: Array<BrickVolume>
}

/**
 * An App's configuration as its Kiln file says, made from the one saved
 * now. What the file set before is the file's to change or take away; every
 * other part of the configuration is its owner's and stays.
 *
 * - A variable, a mounted file or a published port it no longer names is
 *   removed, and a folder it no longer keeps is unmounted: its volume stays,
 *   with what it holds.
 * - A limit it no longer sets stays as it last was, its owner's to change.
 * - What it sets that its owner had set themselves becomes the file's.
 */
export function kilnConfiguration(input: {
  answers: Readonly<Record<string, BrickInputValue>>
  app: { id: string; name: string }
  commit: string
  config: AppConfig
  domains: ReadonlyArray<KilnInstalledDomain>
  files: ReadonlyArray<{ content: string; path: string }>
  /** What the file held before; null for an App it is only now making. */
  held: AppBrickRecord | null
  install: KilnInstall
  name: string
  path: string
  source: string
}): KilnConfiguration {
  const { app, config, held, install } = input
  const { deploy } = install
  const changes: Array<string> = []
  // Its variables: the file's in place of those it set before.
  const before = appEnvironmentVariables(config.environment)
  const heldNames = held?.environment ?? []
  for (const [name, value] of Object.entries(deploy.environment)) {
    if (!Object.hasOwn(before, name)) changes.push(`Set ${name}`)
    else if (before[name] !== value) changes.push(`Changed ${name}`)
  }
  for (const name of heldNames) {
    if (!Object.hasOwn(deploy.environment, name)) {
      changes.push(`Removed ${name}`)
    }
  }
  const environment = appEnvironmentWith(
    config.environment,
    heldNames,
    deploy.environment
  )
  const command = deploy.command ?? ""
  if (command !== config.command) changes.push("Changed its start command")
  if ((deploy.ready ?? null) !== (config.healthcheck?.command ?? null)) {
    changes.push("Changed its health check")
  }
  // The ports it publishes, beside those its owner published themselves.
  const published = new Set(held?.ports ?? [])
  const publishes = appBrickPublishes(deploy.ports)
  const ports = [
    ...config.ports.filter(
      (port) =>
        !published.has(`${port.containerPort}/${port.protocol}`) &&
        !publishes.includes(`${port.containerPort}/${port.protocol}`)
    ),
    ...(deploy.ports ?? []),
  ]
  if (JSON.stringify(ports) !== JSON.stringify(config.ports)) {
    changes.push("Changed the ports it publishes")
  }
  // What it mounts. A folder the file kept before and no longer does is
  // unmounted, and so is anything at a path the file takes now.
  const folders = install.volumes.map(({ path }) => path)
  const taken = new Set([...folders, ...input.files.map(({ path }) => path)])
  const heldFiles = new Set(held?.file?.files ?? [])
  const dropped = new Set(
    (held?.volumes ?? []).filter((folder) => !folders.includes(folder))
  )
  const ownerMounts = config.mounts.filter((mount) => {
    const own = mount.service === null || mount.service === APP_SERVICE
    if (!own) return true
    // A folder it keeps stays on whichever writable volume its owner put
    // it on.
    if (
      folders.includes(mount.target) &&
      mount.source.type === "volume" &&
      !mount.readOnly
    ) {
      return true
    }
    if (mount.source.type === "file" && heldFiles.has(mount.target)) {
      return false
    }
    return !taken.has(mount.target) && !dropped.has(mount.target)
  })
  for (const folder of dropped) {
    changes.push(`Stopped mounting ${folder} (its volume stays)`)
  }
  const unkept = install.volumes.filter(
    ({ path }) => !ownerMounts.some((mount) => mount.target === path)
  )
  const volumes = kilnVolumes(app, unkept)
  for (const { folder } of volumes) changes.push(`Kept ${folder} on a volume`)
  const fileMounts = input.files.map(({ content, path }) => ({
    id: fileMountId(app.id, path),
    readOnly: true,
    service: null,
    source: { content, type: "file" as const },
    target: path,
  }))
  for (const mount of fileMounts) {
    const was = config.mounts.find(
      (other) => other.target === mount.target && other.source.type === "file"
    )
    if (!was) changes.push(`Mounted a file at ${mount.target}`)
    else if (
      was.source.type === "file" &&
      was.source.content !== mount.source.content
    ) {
      changes.push(`Changed the file at ${mount.target}`)
    }
  }
  for (const target of heldFiles) {
    if (!fileMounts.some((mount) => mount.target === target)) {
      changes.push(`Removed the file at ${target}`)
    }
  }
  // Its limits, each field the file sets; the rest are its owner's.
  const serviceLimits = { ...config.serviceLimits }
  const limits: Record<string, Array<"cpu" | "memory">> = {}
  for (const [service, limit] of Object.entries(install.limits)) {
    const key = service === "" ? APP_SERVICE : service
    const current = serviceLimits[key]
    const next = {
      cpuMillis: limit.cpuMillis ?? current?.cpuMillis ?? null,
      memoryBytes: limit.memoryBytes ?? current?.memoryBytes ?? null,
    }
    if (
      next.cpuMillis !== (current?.cpuMillis ?? null) ||
      next.memoryBytes !== (current?.memoryBytes ?? null)
    ) {
      changes.push(
        service === "" ? "Changed its limits" : `Changed ${service}'s limits`
      )
    }
    serviceLimits[key] = next
    limits[service] = limitFields(limit)
  }
  const { healthcheck: _checked, ...rest } = config
  return {
    changes,
    config: {
      ...rest,
      command,
      environment,
      ...(deploy.ready === undefined
        ? {}
        : { healthcheck: { command: deploy.ready } }),
      mounts: [...ownerMounts, ...brickVolumeMounts(volumes), ...fileMounts],
      ports,
      serviceLimits,
      sourceType: "github",
    },
    record: {
      answers: { ...input.answers },
      environment: Object.keys(deploy.environment),
      file: {
        commit: input.commit,
        domains: input.domains.map((domain) =>
          kilnRouteKey({ hostname: domain.hostname, path: domain.path })
        ),
        files: fileMounts.map((mount) => mount.target),
        limits,
        path: input.path,
      },
      name: input.name,
      ...(publishes.length > 0 ? { ports: publishes } : {}),
      revision: 1,
      source: input.source,
      volumes: folders,
    },
    volumes,
  }
}

/** Where a repository's Kiln file is kept, as a Brick's source is written. */
export const kilnFileSource = (
  repository: string,
  branch: string,
  path: string
) =>
  `https://raw.githubusercontent.com/${repository}/${branch
    .split("/")
    .map(encodeURIComponent)
    .join("/")}/${path}`
