import { createHash } from "node:crypto"

import {
  APP_MOUNT_FILE_MAX_LENGTH,
  APP_SERVICE,
  KILN_FILE_MAX_BYTES,
  RELAY_VOLUME_NAME_MAX_LENGTH,
  appConfigSchema,
  appEnvironmentVariables,
  appEnvironmentWith,
  kilnFileNames,
  readKilnFile,
  type AppConfig,
  type AppMount,
  type KilnFile,
  type KilnMount,
} from "@workspace/contracts"
import { Effect, Result } from "effect"
import { parseDocument } from "yaml"

import { ExternalServiceError, KilnFileError } from "@/effect/errors"
import {
  GitHubFileNotTextError,
  getGitHubTextFileEffect,
  listGitHubTopFilesEffect,
} from "@/effect/github-api"

// The Kiln file in an App's repository: reading it at a branch or a commit,
// and what it makes of the App's configuration. Hearth reads it, since
// Hearth keeps the configuration; a Relay only ever builds what that says.

/**
 * A failure to do with a Kiln file that something else caused: GitHub, or
 * a Relay. Its message says why in the other's words. Its summary says so
 * only where those are Hearth's own, for a refusal of GitHub's marked as
 * one. GitHub's rate limit is no file's fault and passes as it is, to be
 * tried again.
 */
export function kilnFileFailure(what: string, cause: unknown, after = "") {
  if (
    cause instanceof ExternalServiceError &&
    cause.refusal === "rate_limited"
  ) {
    return cause
  }
  const said = cause instanceof Error ? cause.message : String(cause)
  const own =
    (cause instanceof ExternalServiceError && cause.refusal !== undefined) ||
    cause instanceof GitHubFileNotTextError
  return new KilnFileError({
    message: `${what} (${said})${after}`,
    summary: `${what}${own ? ` (${said})` : ""}${after}`,
  })
}

/**
 * A repository's Kiln file, read, or what is wrong with it. `diagnostic`
 * is its parser's own account of that, which quotes the file: it is for
 * whoever is shown the file's problem on a page, and goes nowhere that
 * takes only Hearth's words.
 */
export type RepositoryKilnFile = { path: string } & (
  | { file: KilnFile }
  | { problem: string; diagnostic?: string }
)

/** A Kiln file's problem as a page says it: the parser's account, if any. */
export const kilnFileProblemShown = (read: {
  problem: string
  diagnostic?: string
}) => read.diagnostic ?? read.problem

function documentOf(
  path: string,
  text: string
): { document: unknown } | { problem: string; diagnostic: string } {
  const unparsed = (problem: string) => (cause: unknown) => ({
    diagnostic: cause instanceof Error ? cause.message : String(cause),
    problem,
  })
  if (path.endsWith(".json")) {
    return Result.try({
      try: () => ({ document: JSON.parse(text) as unknown }),
      catch: unparsed("It isn't valid JSON"),
    }).pipe(Result.merge)
  }
  const document = parseDocument(text, { prettyErrors: true, uniqueKeys: true })
  const [error] = document.errors
  if (error) {
    const at = error.linePos?.[0]
    return {
      diagnostic: error.message,
      problem: at
        ? `It isn't valid YAML at line ${at.line}, column ${at.col}`
        : "It isn't valid YAML",
    }
  }
  return Result.try({
    try: () => ({ document: document.toJS({ maxAliasCount: 20 }) as unknown }),
    catch: unparsed("It isn't valid YAML"),
  }).pipe(Result.merge)
}

/** The Kiln file at a path of a repository, at a branch or commit. */
export const readKilnFileAtEffect = Effect.fn("KilnFile.readAt")(function* (
  token: string,
  repository: string,
  path: string,
  ref: string
) {
  // Read as it is written: one that isn't text would be read changed.
  const read = yield* getGitHubTextFileEffect(
    token,
    repository,
    path,
    ref,
    KILN_FILE_MAX_BYTES
  ).pipe(
    Effect.map((text) => ({ text })),
    Effect.catchTag("GitHubFileNotTextError", () =>
      Effect.succeed({ problem: "It isn't UTF-8 text" })
    ),
    Effect.catchIf(
      (cause) => cause.refusal === "too_large",
      () => Effect.succeed({ problem: "It is too large to be a Kiln file" })
    )
  )
  if ("problem" in read) {
    return { path, problem: read.problem } satisfies RepositoryKilnFile
  }
  const parsed = documentOf(path, read.text)
  if ("problem" in parsed) {
    return { path, ...parsed } satisfies RepositoryKilnFile
  }
  return {
    path,
    ...readKilnFile(parsed.document),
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

/**
 * What the files a Kiln file mounts from its repository hold at a commit,
 * each by its path there.
 */
export const readKilnMountedFilesEffect = Effect.fn("KilnFile.mounted")(
  function* (token: string, repository: string, ref: string, file: KilnFile) {
    const paths = [
      ...new Set(
        file.mounts.flatMap((mount) => ("file" in mount ? [mount.file] : []))
      ),
    ]
    // Kept as it is in the repository, so only what is text is taken.
    const read = yield* Effect.forEach(paths, (path) =>
      getGitHubTextFileEffect(
        token,
        repository,
        path,
        ref,
        APP_MOUNT_FILE_MAX_LENGTH
      ).pipe(
        Effect.mapError((cause) =>
          kilnFileFailure(
            `mounts: ${path} couldn't be read from the repository`,
            cause
          )
        ),
        Effect.map((content) => [path, content] as const)
      )
    )
    return Object.fromEntries(read)
  }
)

const hash = (...parts: ReadonlyArray<string>) =>
  createHash("sha1").update(parts.join("\n")).digest("hex")

/** A volume a Kiln file names, as its App's Relay keeps it. */
export interface KilnVolume {
  id: string
  name: string
}

/**
 * The volume of an App's that a Kiln file knows by a name. The same App
 * and name are the same volume whenever it is asked for, so mounting it
 * somewhere else moves nothing it holds.
 */
export function kilnVolume(
  app: { id: string; name: string },
  name: string
): KilnVolume {
  const room = Math.max(0, RELAY_VOLUME_NAME_MAX_LENGTH - name.length - 1)
  return {
    id: hash("kiln.file.volume", app.id, name),
    name: `${app.name.slice(0, room)} ${name}`
      .trim()
      .slice(0, RELAY_VOLUME_NAME_MAX_LENGTH),
  }
}

// A mount and a port as an App has one of each: by where it is.
const mountKey = (mount: { service: string | null; target: string }) =>
  `${mount.service ?? ""}:${mount.target}`
const portKey = (port: { containerPort: number; protocol: string }) =>
  `${port.containerPort}/${port.protocol}`

/**
 * What a Kiln file set of an App's configuration, to know it by when the
 * file is read again: everything else is its owner's.
 */
export interface KilnFileHeld {
  /** The variables it set, by name. */
  environment: Array<string>
  /** Which of the start command and health check it set. */
  holds: Array<"command" | "healthcheck">
  /** The limits it set, by service: `cpu`, `memory` or both. */
  limits: Record<string, Array<"cpu" | "memory">>
  /** What it mounted, each as its service and path (`:/data`). */
  mounts: Array<string>
  /** The ports it published, each as `25/tcp`. */
  ports: Array<string>
}

/**
 * What a change by hand would alter that an App's Kiln file set, or null.
 * The file would put it back when the App next deploys, so it is refused
 * and said where to change. Everything the file didn't set is its
 * owner's.
 */
export function heldByKilnFile(
  saved: AppConfig,
  next: AppConfig,
  held: KilnFileHeld
): string | null {
  // The file is in the repository it deploys from: an App that deployed
  // from somewhere else would follow a file no deployment reads.
  if (next.sourceType !== saved.sourceType) return "Where it deploys from"
  if (held.holds.includes("command") && next.command !== saved.command) {
    return "Its start command"
  }
  if (
    held.holds.includes("healthcheck") &&
    next.healthcheck?.command !== saved.healthcheck?.command
  ) {
    return "Its health check"
  }
  if (next.ports !== saved.ports) {
    // Every entry for it: one more, at another host port, is a change too.
    const at = (ports: AppConfig["ports"], key: string) =>
      JSON.stringify(ports.filter((port) => portKey(port) === key))
    const port = held.ports.find(
      (key) => at(saved.ports, key) !== at(next.ports, key)
    )
    if (port !== undefined) return `The published port ${port}`
  }
  if (next.mounts !== saved.mounts) {
    // The whole mount is the file's, but the ID Hearth knows it by.
    const at = (mounts: AppConfig["mounts"], key: string) => {
      const mount = mounts.find((other) => mountKey(other) === key)
      return JSON.stringify(mount ? [mount.source, mount.readOnly] : null)
    }
    const mount = held.mounts.find(
      (key) => at(saved.mounts, key) !== at(next.mounts, key)
    )
    if (mount !== undefined) {
      return `What is mounted at ${mount.slice(mount.indexOf(":") + 1)}`
    }
  }
  // The limits it sets, each of the service it names. A Dockerfile's one
  // container goes by no name there.
  for (const [service, fields] of Object.entries(held.limits)) {
    const key = service === "" ? APP_SERVICE : service
    const before = saved.serviceLimits[key]
    const after = next.serviceLimits[key]
    if (
      fields.includes("memory") &&
      (before?.memoryBytes ?? null) !== (after?.memoryBytes ?? null)
    ) {
      return service === "" ? "Its memory limit" : `${service}'s memory limit`
    }
    if (
      fields.includes("cpu") &&
      (before?.cpuMillis ?? null) !== (after?.cpuMillis ?? null)
    ) {
      return service === "" ? "Its CPU limit" : `${service}'s CPU limit`
    }
  }
  if (next.environment === saved.environment) return null
  const before = appEnvironmentVariables(saved.environment)
  const after = appEnvironmentVariables(next.environment)
  return (
    held.environment.find((name) => before.get(name) !== after.get(name)) ??
    null
  )
}

/** What a Kiln file makes of an App's configuration. */
export interface KilnConfiguration {
  /**
   * What it changed, a line each, for whoever reads the deployment. Names
   * only: never a value.
   */
  changes: Array<string>
  config: AppConfig
  held: KilnFileHeld
  /** The volumes it names, to be there before its App mounts them. */
  volumes: Array<KilnVolume>
}

/**
 * An App's configuration as its Kiln file says, made from the one saved
 * now. What the file set before is the file's to change or take away;
 * every other part of the configuration is its owner's and stays.
 *
 * - A variable, a mount or a published port it no longer names is removed.
 *   A volume it no longer mounts stays on its Relay, with what it holds.
 * - A start command or health check it set and no longer says goes back to
 *   its image's own; one it never said stays as its owner has it.
 * - A limit it no longer sets stays as it last was, its owner's to change.
 * - What it sets that its owner had set themselves becomes the file's.
 */
export function kilnConfiguration(input: {
  app: { id: string; name: string }
  config: AppConfig
  /**
   * The variables its `connect` gives, filled from the databases it
   * reaches as they are now.
   */
  connected: Readonly<Record<string, string>>
  file: KilnFile
  /** What each file it mounts from its repository holds, by its path. */
  files: Readonly<Record<string, string>>
  /** What the file set before; null for an App it is only now making. */
  held: KilnFileHeld | null
}): KilnConfiguration {
  const { app, config, file, held } = input
  const changes: Array<string> = []
  // Its variables, those it reaches its databases by among them: the
  // file's in place of those it set before.
  const variables = { ...file.environment, ...input.connected }
  const before = appEnvironmentVariables(config.environment)
  for (const [name, value] of Object.entries(variables)) {
    if (!before.has(name)) changes.push(`Set ${name}`)
    else if (before.get(name) !== value) changes.push(`Changed ${name}`)
  }
  for (const name of held?.environment ?? []) {
    if (!Object.hasOwn(variables, name)) changes.push(`Removed ${name}`)
  }
  const environment = appEnvironmentWith(
    config.environment,
    held?.environment ?? [],
    variables
  )
  const said = (part: "command" | "healthcheck") =>
    held?.holds.includes(part) === true
  const command = file.command ?? (said("command") ? "" : config.command)
  const healthcheck =
    file.healthcheck ?? (said("healthcheck") ? undefined : config.healthcheck)
  if (command !== config.command) changes.push("Changed its start command")
  if (
    (healthcheck?.command ?? null) !== (config.healthcheck?.command ?? null)
  ) {
    changes.push("Changed its health check")
  }
  // The ports it publishes, beside those its owner published themselves.
  const published = new Set([
    ...(held?.ports ?? []),
    ...file.ports.map(portKey),
  ])
  const ports = [
    ...config.ports.filter((port) => !published.has(portKey(port))),
    ...file.ports,
  ]
  if (JSON.stringify(ports) !== JSON.stringify(config.ports)) {
    changes.push("Changed the ports it publishes")
  }
  // What it mounts, beside what its owner mounted themselves. Each is the
  // file's whole: where it is, what it mounts and whether it is read-only.
  const volumes = new Map<string, KilnVolume>()
  const mounted = file.mounts.map((mount): AppMount => {
    const where = { service: mount.service, target: mount.path }
    return {
      // The same for the same App and place whenever it is made.
      id: hash("kiln.file.mount", app.id, mountKey(where)).slice(0, 16),
      readOnly: mount.readOnly,
      ...where,
      source: sourceOf(app, mount, input.files, volumes),
    }
  })
  const taken = new Set([...(held?.mounts ?? []), ...mounted.map(mountKey)])
  const mounts = [
    ...config.mounts.filter((mount) => !taken.has(mountKey(mount))),
    ...mounted,
  ]
  const was = new Map(config.mounts.map((mount) => [mountKey(mount), mount]))
  for (const mount of mounted) {
    const earlier = was.get(mountKey(mount))
    if (!earlier) changes.push(`Mounted ${mount.target}`)
    else if (
      JSON.stringify([earlier.source, earlier.readOnly]) !==
      JSON.stringify([mount.source, mount.readOnly])
    ) {
      changes.push(`Changed what is mounted at ${mount.target}`)
    }
  }
  for (const key of held?.mounts ?? []) {
    if (!mounted.some((mount) => mountKey(mount) === key)) {
      changes.push(`Stopped mounting ${key.slice(key.indexOf(":") + 1)}`)
    }
  }
  // Its limits, each field the file sets; the rest are its owner's.
  const serviceLimits = { ...config.serviceLimits }
  const limits: Record<string, Array<"cpu" | "memory">> = {}
  for (const [service, limit] of Object.entries(file.limits)) {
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
    limits[service] = [
      ...(limit.cpuMillis === undefined ? [] : (["cpu"] as const)),
      ...(limit.memoryBytes === undefined ? [] : (["memory"] as const)),
    ]
  }
  const { healthcheck: _checked, ...rest } = config
  return {
    changes,
    config: {
      ...rest,
      command,
      environment,
      ...(healthcheck === undefined ? {} : { healthcheck }),
      mounts,
      ports,
      serviceLimits,
      sourceType: "github",
    },
    held: {
      environment: Object.keys(variables),
      holds: [
        ...(file.command === undefined ? [] : (["command"] as const)),
        ...(file.healthcheck === undefined ? [] : (["healthcheck"] as const)),
      ],
      limits,
      mounts: mounted.map(mountKey),
      ports: file.ports.map(portKey),
    },
    volumes: [...volumes.values()],
  }
}

// What a mount mounts, as an App's configuration says it. A volume it
// names is noted, to be made before the App mounts it.
function sourceOf(
  app: { id: string; name: string },
  mount: KilnMount,
  files: Readonly<Record<string, string>>,
  volumes: Map<string, KilnVolume>
): AppMount["source"] {
  if ("volume" in mount) {
    const volume = kilnVolume(app, mount.volume)
    volumes.set(volume.id, volume)
    return { type: "volume", volumeId: volume.id }
  }
  if ("host" in mount) return { path: mount.host, type: "host" }
  return {
    content: "file" in mount ? (files[mount.file] ?? "") : mount.content,
    type: "file",
  }
}

/**
 * Why what a Kiln file makes can't be saved, or null when it can: a
 * configuration is read back through its schema, so one saved outside it,
 * as with more mounts than an App may have once the file's are beside its
 * owner's, could never be read again.
 */
export function kilnConfigurationProblem(
  made: Pick<KilnConfiguration, "config">
): string | null {
  const issue = appConfigSchema.safeParse(made.config).error?.issues[0]
  if (!issue) return null
  const [part] = issue.path
  const what =
    part === "mounts"
      ? "more mounts than an App may have, or two at one path"
      : part === "environment"
        ? "a longer environment than an App may have"
        : part === "ports"
          ? "more published ports than an App may have"
          : `${issue.path.map(String).join(".")}: ${issue.message}`
  return `With what its owner set beside it, it would give the App ${what}`
}
