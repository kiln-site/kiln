/**
 * Relay's client for the Docker Engine API on its Docker socket.
 *
 * Each `docker` CLI call starts a Go process that, in turn, makes these same
 * requests; Relay's snapshot loop alone made two of them every two seconds.
 * Talking to the socket directly answers the same questions without a process.
 *
 * Paths are unversioned and the client doesn't negotiate a version, so the
 * daemon answers every request in its own current API version.
 *
 * Execs that stream stdio (database clients, backups, terminals) run over
 * connections Docker upgrades, as `docker exec` does.
 *
 * Pulls take registry credentials from their caller, or else from the Docker
 * config file (see `./registry-auth.js`).
 *
 * Containers Relay creates are described in its own terms (see
 * `./docker-container-spec.js`).
 *
 * Dockerfile builds and Compose projects run the standalone `docker-buildx`
 * and `docker-compose` binaries instead (see `./apps.js`).
 */
import { Agent, type IncomingHttpHeaders, request } from "node:http"
import { type Duplex, PassThrough, type Readable, Writable } from "node:stream"
import { StringDecoder } from "node:string_decoder"
import { Bytes, Clock, Effect, Predicate, Result, Stream } from "effect"
import { Tar } from "effect/encoding"

import type { RegistryLogin } from "@workspace/contracts"

import { withLogLimit } from "./container-logs.js"
import {
  normalizedReference,
  parseImageReference,
  repositoryName,
} from "./docker-reference.js"
import { DockerEngineError } from "./effect/errors.js"
import { registryAuthHeader } from "./registry-auth.js"

export { DockerEngineError }

// The same defaults `command()` gave each CLI call.
const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_MAX_BYTES = 4 * 1024 * 1024
const MAX_ERROR_BYTES = 64 * 1024
// How long an exec that has closed its output may take to report its code.
const EXIT_CODE_WAIT_MS = 10_000
// Longer lines are cut, so one line without an end can't grow without limit.
const MAX_LINE_CHARACTERS = 1024 * 1024

// Reuses connections between requests; idle ones don't keep Relay running.
const agent = new Agent({ keepAlive: true })

export type DockerFilters = Readonly<Record<string, ReadonlyArray<string>>>

export type DockerPortBinding = { HostIp?: string; HostPort?: string }

export interface DockerContainerSummary {
  readonly Id: string
  readonly Image: string
  readonly ImageID?: string
  readonly Labels: Readonly<Record<string, string>> | null
  readonly NetworkSettings?: {
    readonly Networks?: Readonly<Record<string, unknown>> | null
  } | null
  readonly Names: ReadonlyArray<string>
  readonly Ports: ReadonlyArray<{
    readonly IP?: string
    readonly PrivatePort: number
    readonly PublicPort?: number
    readonly Type: string
  }> | null
  readonly State: string
  /** As `docker ps` says it: `Up 5 minutes (healthy)`, `Exited (1) …`. */
  readonly Status?: string
  readonly Mounts?: ReadonlyArray<DockerMount>
}

/** One of Docker's events, as `events` streams them. */
export interface DockerEvent {
  readonly Type?: string
  readonly Action?: string
  /** When it happened, in nanoseconds since 1970, as Docker's digits. */
  readonly timeNano?: string
  readonly Actor?: {
    readonly ID?: string
    /** A container's labels, with its `name`, `image`, and `exitCode`. */
    readonly Attributes?: Readonly<Record<string, string>>
  }
}

/** A container's mount, as both container listing and inspection report it. */
export interface DockerMount {
  readonly Destination: string
  // A volume's name; binds and tmpfs have none.
  readonly Name?: string
  readonly RW: boolean
  readonly Source: string
  readonly Type?: string
}

/** The parts of `GET /containers/{id}/json` Relay reads. */
export interface DockerContainerInspect {
  readonly Config: {
    readonly AttachStdin?: boolean
    readonly AttachStdout?: boolean
    readonly Env?: ReadonlyArray<string> | null
    readonly Hostname?: string
    readonly Image: string
    readonly Labels: Readonly<Record<string, string>> | null
    readonly OpenStdin?: boolean
    readonly Tty?: boolean
  }
  readonly HostConfig?: {
    readonly Memory?: number
    readonly NetworkMode?: string
    readonly PortBindings?: Readonly<
      Record<string, ReadonlyArray<DockerPortBinding> | null>
    > | null
    readonly RestartPolicy?: {
      readonly MaximumRetryCount?: number
      readonly Name?: string
    }
  }
  readonly Id: string
  readonly Mounts?: ReadonlyArray<DockerMount>
  readonly Name: string
  readonly NetworkSettings?: {
    readonly Networks?: Readonly<
      Record<
        string,
        {
          readonly Aliases?: ReadonlyArray<string> | null
          // Docker 26 and later: its name, short ID, and aliases.
          readonly DNSNames?: ReadonlyArray<string> | null
          readonly IPAddress?: string
        }
      >
    > | null
  }
  readonly State: {
    readonly Error?: string
    readonly ExitCode: number
    readonly FinishedAt: string
    readonly Health?: { readonly Status: string }
    readonly OOMKilled: boolean
    readonly Restarting: boolean
    readonly Running: boolean
    readonly StartedAt: string
    readonly Status: string
  }
}

export interface DockerNetwork {
  readonly IPAM?: {
    readonly Config?: ReadonlyArray<{ readonly Subnet?: string }> | null
  }
  readonly Containers?: Readonly<
    Record<string, { readonly IPv4Address?: string; readonly Name: string }>
  > | null
  readonly Id: string
  readonly Labels: Readonly<Record<string, string>> | null
  readonly Name: string
}

export interface DockerVolume {
  readonly CreatedAt?: string
  readonly Labels: Readonly<Record<string, string>> | null
  // The volume's folder on the host, as the daemon sees it.
  readonly Mountpoint?: string
  readonly Name: string
}

export interface DockerVolumeUsage {
  readonly Name: string
  // Size is -1 when Docker can't measure the volume.
  readonly UsageData?: { readonly Size: number } | null
}

/** One image, as `GET /images/json` lists it. */
export interface DockerImageSummary {
  readonly Id: string
  readonly Labels?: Readonly<Record<string, string>> | null
  // Seconds since the epoch.
  readonly Created?: number
  // Docker may also list digest-only pulls here, even after every tag moved on.
  readonly RepoTags?: ReadonlyArray<string> | null
  readonly RepoDigests?: ReadonlyArray<string> | null
  readonly Size?: number
  // What it shares with other images; -1 when Docker didn't count it.
  readonly SharedSize?: number
}

/** BuildKit's cache, as `docker system df` reports each record. */
export interface DockerBuildCacheRecord {
  readonly InUse?: boolean
  readonly Shared?: boolean
  readonly Size?: number
}

export interface DockerImage {
  readonly Config?: {
    readonly Labels?: Readonly<Record<string, string>> | null
  } | null
  readonly Id: string
}

export interface DockerOutput {
  readonly stderr: string
  readonly stdout: string
}

export interface DockerLogOptions {
  /** Whether the container has a TTY, whose output is not multiplexed. */
  readonly tty: boolean
  /** RFC 3339 times, as the CLI's `--since` and `--until` take them. */
  readonly since?: string
  readonly until?: string
  readonly tail?: number
}

interface Exchange {
  readonly method: "DELETE" | "GET" | "HEAD" | "POST"
  readonly path: string
  readonly body?: unknown
  readonly headers?: Readonly<Record<string, string>>
  /** For the whole exchange; `null` waits as long as the answer lasts. */
  readonly timeout?: number | null
  readonly maxBytes?: number
  /**
   * Receives a successful body as it arrives instead of buffering it. A
   * returned reason fails the exchange, as when Docker reports an error
   * within the stream.
   */
  readonly onData?: (chunk: Buffer) => string | undefined
  /** Receives a successful answer's headers. */
  readonly onHeaders?: (headers: IncomingHttpHeaders) => void
}

export class DockerEngine {
  #loggingDriver: {
    readonly name: string | undefined
    readonly until: number
  } | null = null

  constructor(readonly socketPath: string) {}

  version(): Effect.Effect<
    {
      readonly Version: string
      readonly ApiVersion?: string
      // Podman's compatible API names itself here, as "Podman Engine".
      readonly Components?: ReadonlyArray<{ readonly Name?: string }> | null
    },
    DockerEngineError
  > {
    return this.#json({ method: "GET", path: "/version" })
  }

  info(options: { readonly timeout?: number } = {}): Effect.Effect<
    {
      readonly Architecture?: string
      readonly CgroupDriver?: string
      readonly CgroupVersion?: string
      readonly DefaultAddressPools?: ReadonlyArray<{
        readonly Base: string
        readonly Size: number
      }> | null
      readonly DockerRootDir?: string
      readonly KernelVersion?: string
      readonly Labels?: ReadonlyArray<string> | null
      // How the daemon keeps a container's output unless it's told.
      readonly LoggingDriver?: string
      // The host's memory in bytes and its CPUs, or its VM's under Docker
      // Desktop and the like.
      readonly MemTotal?: number
      readonly NCPU?: number
      // The host's /etc/os-release PRETTY_NAME and VERSION_ID.
      readonly OperatingSystem?: string
      readonly OSType?: string
      readonly OSVersion?: string
      readonly SecurityOptions?: ReadonlyArray<string> | null
      readonly ServerVersion?: string
    },
    DockerEngineError
  > {
    return this.#json({
      method: "GET",
      path: "/info",
      timeout: options.timeout,
    })
  }

  // ------------------------------------------------------------- containers

  listContainers(
    options: { readonly all?: boolean; readonly filters?: DockerFilters } = {}
  ): Effect.Effect<ReadonlyArray<DockerContainerSummary>, DockerEngineError> {
    return this.#json({
      method: "GET",
      path: `/containers/json${query({
        all: options.all,
        filters: options.filters && JSON.stringify(options.filters),
      })}`,
    })
  }

  /** `A` is how the caller reads Docker's answer; nothing checks it. */
  inspectContainer<A = DockerContainerInspect>(
    reference: string,
    options: { readonly timeout?: number } = {}
  ): Effect.Effect<A, DockerEngineError> {
    return this.#json({
      method: "GET",
      path: `/containers/${segment(reference)}/json`,
      timeout: options.timeout,
    })
  }

  /** Inspects each container, in order, dropping ones removed meanwhile. */
  inspectContainers<A = DockerContainerInspect>(
    references: ReadonlyArray<string>
  ): Effect.Effect<Array<A>, DockerEngineError> {
    return Effect.forEach(
      references,
      (reference) =>
        this.inspectContainer<A>(reference).pipe(
          Effect.map((container) => [container]),
          Effect.catchIf(isDockerNotFound, () => Effect.succeed([]))
        ),
      { concurrency: 8 }
    ).pipe(Effect.map((containers) => containers.flat()))
  }

  /** Its logs are kept to the installation's limit; see container-logs.ts. */
  createContainer(
    name: string,
    body: unknown
  ): Effect.Effect<{ readonly Id: string }, DockerEngineError> {
    return this.loggingDriver().pipe(
      // What a daemon that can't say makes of the container is its own.
      Effect.orElseSucceed(() => undefined),
      Effect.flatMap((driver) =>
        this.#json<{ readonly Id: string }>({
          body: withLogLimit(body, driver),
          method: "POST",
          path: `/containers/create${query({ name: name || undefined })}`,
          timeout: 60_000,
        })
      )
    )
  }

  /**
   * The daemon's own logging driver. It changes only with the daemon's
   * configuration, so it's asked at most once a minute.
   */
  loggingDriver(): Effect.Effect<string | undefined, DockerEngineError> {
    return Effect.gen({ self: this }, function* () {
      const now = yield* Clock.currentTimeMillis
      if (this.#loggingDriver && now < this.#loggingDriver.until) {
        return this.#loggingDriver.name
      }
      const { LoggingDriver: name } = yield* this.info({ timeout: 10_000 })
      this.#loggingDriver = { name, until: now + 60_000 }
      return name
    })
  }

  /**
   * Waits for a container to reach `condition` and returns its exit code, as
   * `docker wait`. The request holds until then, so start it before the
   * container can exit.
   */
  waitContainer(
    reference: string,
    condition: "next-exit" | "not-running" | "removed"
  ): Effect.Effect<number, DockerEngineError> {
    return this.#json<{
      readonly Error?: { readonly Message?: string } | null
      readonly StatusCode: number
    }>({
      method: "POST",
      path: `/containers/${segment(reference)}/wait${query({ condition })}`,
      timeout: null,
    }).pipe(
      Effect.flatMap((answer) =>
        answer.Error?.Message
          ? Effect.fail(
              new DockerEngineError({
                operation: "POST /containers/{id}/wait",
                reason: answer.Error.Message,
              })
            )
          : Effect.succeed(answer.StatusCode)
      )
    )
  }

  /**
   * Attaches to a container's stdio, as `docker attach` (or `docker run`
   * before it starts the container), and returns the raw connection.
   */
  attachContainer(reference: string): Effect.Effect<Duplex, DockerEngineError> {
    return this.hijack(
      `/containers/${segment(reference)}/attach${query({
        stderr: true,
        stdin: true,
        stdout: true,
        stream: true,
      })}`
    )
  }

  /** Succeeds when the container is already running, as `docker start`. */
  startContainer(
    reference: string,
    options: { readonly timeout?: number } = {}
  ): Effect.Effect<void, DockerEngineError> {
    return this.#empty({
      method: "POST",
      path: `/containers/${segment(reference)}/start`,
      timeout: options.timeout,
    })
  }

  /** Succeeds when the container is already stopped, as `docker stop`. */
  stopContainer(
    reference: string,
    options: { readonly seconds?: number; readonly timeout?: number } = {}
  ): Effect.Effect<void, DockerEngineError> {
    return this.#empty({
      method: "POST",
      path: `/containers/${segment(reference)}/stop${query({ t: options.seconds })}`,
      timeout: options.timeout,
    })
  }

  restartContainer(
    reference: string,
    options: { readonly seconds?: number; readonly timeout?: number } = {}
  ): Effect.Effect<void, DockerEngineError> {
    return this.#empty({
      method: "POST",
      path: `/containers/${segment(reference)}/restart${query({ t: options.seconds })}`,
      timeout: options.timeout,
    })
  }

  /** Fails when the container is not running, as `docker kill`. */
  killContainer(
    reference: string,
    options: { readonly signal?: string; readonly timeout?: number } = {}
  ): Effect.Effect<void, DockerEngineError> {
    return this.#empty({
      method: "POST",
      path: `/containers/${segment(reference)}/kill${query({ signal: options.signal })}`,
      timeout: options.timeout,
    })
  }

  /**
   * Removes a container. Forced removal of one that no longer exists
   * succeeds, as `docker rm --force` does.
   */
  removeContainer(
    reference: string,
    options: {
      readonly force?: boolean
      readonly timeout?: number
      /** Its anonymous volumes too, as `docker rm --volumes`. */
      readonly volumes?: boolean
    } = {}
  ): Effect.Effect<void, DockerEngineError> {
    const removal = this.#empty({
      method: "DELETE",
      path: `/containers/${segment(reference)}${query({ force: options.force, v: options.volumes })}`,
      timeout: options.timeout,
    })
    return options.force
      ? removal.pipe(Effect.catchIf(isDockerNotFound, () => Effect.void))
      : removal
  }

  renameContainer(
    reference: string,
    name: string
  ): Effect.Effect<void, DockerEngineError> {
    return this.#empty({
      method: "POST",
      path: `/containers/${segment(reference)}/rename${query({ name })}`,
    })
  }

  /** `docker update --restart=<policy>[:<maximum retries>]`. */
  setRestartPolicy(
    reference: string,
    policy: string,
    maximumRetryCount?: number
  ): Effect.Effect<void, DockerEngineError> {
    return this.#empty({
      body: {
        RestartPolicy: {
          Name: policy,
          ...(maximumRetryCount !== undefined && {
            MaximumRetryCount: maximumRetryCount,
          }),
        },
      },
      method: "POST",
      path: `/containers/${segment(reference)}/update`,
    })
  }

  /**
   * `docker update --memory --memory-swap --cpus`, without restarting the
   * container. Docker can't remove a limit this way: 0 leaves it unchanged.
   */
  updateContainerResources(
    reference: string,
    resources: { readonly memoryBytes?: number; readonly nanoCpus?: number }
  ): Effect.Effect<void, DockerEngineError> {
    return this.#empty({
      body: {
        ...(resources.memoryBytes !== undefined && {
          Memory: resources.memoryBytes,
          MemorySwap: resources.memoryBytes,
        }),
        ...(resources.nanoCpus !== undefined && {
          NanoCpus: resources.nanoCpus,
        }),
      },
      method: "POST",
      path: `/containers/${segment(reference)}/update`,
    })
  }

  /**
   * A container's stats. Docker waits a second for a second reading, to
   * work out CPU use since the first, unless `oneShot` asks for the first
   * alone, whose counters are only totals.
   */
  containerStats(
    reference: string,
    options: { readonly oneShot?: boolean } = {}
  ): Effect.Effect<unknown, DockerEngineError> {
    return this.#json({
      maxBytes: 1024 * 1024,
      method: "GET",
      path: `/containers/${segment(reference)}/stats${query({
        stream: false,
        "one-shot": options.oneShot || undefined,
      })}`,
      timeout: 2_500,
    })
  }

  /**
   * Hands each event Docker reports to `onEvent`, until the effect is
   * interrupted or Docker ends the stream: from now on, or first those it
   * still holds from `since` (Unix seconds) onwards.
   */
  events(
    filters: DockerFilters,
    options: { readonly since?: number | undefined },
    onEvent: (event: DockerEvent) => void
  ): Effect.Effect<void, DockerEngineError> {
    const lines = lineReader((line) => {
      if (!line.trim()) return
      // A line Docker cut short says nothing to count.
      const event = Result.try(
        () =>
          // As a string, since nanoseconds since 1970 are past what a
          // number holds exactly.
          JSON.parse(
            line.replace(/"timeNano":(\d+)/, '"timeNano":"$1"')
          ) as DockerEvent
      )
      if (Result.isSuccess(event)) onEvent(event.success)
    })
    return this.#exchange({
      method: "GET",
      onData: (chunk) => {
        lines.read(chunk)
        return undefined
      },
      path: `/events${query({
        filters: JSON.stringify(filters),
        since: options.since,
      })}`,
      timeout: null,
    }).pipe(Effect.asVoid)
  }

  resizeContainer(
    reference: string,
    size: { readonly columns: number; readonly rows: number }
  ): Effect.Effect<void, DockerEngineError> {
    return this.#empty({
      method: "POST",
      path: `/containers/${segment(reference)}/resize${query({
        h: size.rows,
        w: size.columns,
      })}`,
      timeout: 5_000,
    })
  }

  /**
   * Whether a path exists in the container's filesystem, as Docker sees it
   * (`GET /containers/{id}/archive`). Answers false when the container or
   * the path doesn't exist.
   */
  containerPathExists(
    reference: string,
    path: string
  ): Effect.Effect<boolean, DockerEngineError> {
    return this.#exchange({
      maxBytes: 1024 * 1024,
      method: "GET",
      path: `/containers/${segment(reference)}/archive${query({ path })}`,
      timeout: 10_000,
    }).pipe(
      Effect.as(true),
      Effect.catchIf(isDockerNotFound, () => Effect.succeed(false))
    )
  }

  /**
   * One file's bytes from the container's filesystem, as Docker sees it
   * (`GET /containers/{id}/archive`), following a link at the path; null
   * when the container or the path doesn't exist. Fails for anything but a
   * file of at most `maxBytes`.
   */
  readContainerFile(
    reference: string,
    path: string,
    maxBytes: number
  ): Effect.Effect<
    { readonly bytes: Buffer; readonly modifiedAt: number } | null,
    DockerEngineError
  > {
    const operation = "GET /containers/{id}/archive"
    return this.containerPathTarget(reference, path).pipe(
      Effect.flatMap((target) =>
        target === null
          ? Effect.succeed(null)
          : this.#exchange({
              // The archive wraps the file in a tar header and padding.
              maxBytes: maxBytes + 64 * 1024,
              method: "GET",
              path: `/containers/${segment(reference)}/archive${query({ path: target })}`,
              timeout: 15_000,
            }).pipe(
              Effect.catchIf(isDockerNotFound, () => Effect.succeed(null)),
              Effect.flatMap((archive) =>
                archive === null
                  ? Effect.succeed(null)
                  : firstTarFile(archive, maxBytes).pipe(
                      Effect.mapError(
                        (cause) =>
                          new DockerEngineError({
                            cause,
                            operation,
                            reason: Tar.isTarError(cause)
                              ? "Docker returned an invalid archive"
                              : cause.message,
                          })
                      )
                    )
              )
            )
      )
    )
  }

  /**
   * Where a path in the container's filesystem leads, as Docker sees it
   * (`HEAD /containers/{id}/archive`): the path a symlink resolves to, or
   * the path itself; null when nothing is there. It answers for a container
   * that was only created, setting up its mounts for the look.
   */
  containerPathTarget(
    reference: string,
    path: string
  ): Effect.Effect<string | null, DockerEngineError> {
    let stat: string | undefined
    return this.#exchange({
      method: "HEAD",
      onHeaders: (headers) => {
        const value = headers["x-docker-container-path-stat"]
        stat = Array.isArray(value) ? value[0] : value
      },
      path: `/containers/${segment(reference)}/archive${query({ path })}`,
      timeout: 10_000,
    }).pipe(
      Effect.map(() => {
        const decoded = stat
          ? (JSON.parse(Buffer.from(stat, "base64").toString("utf8")) as {
              readonly linkTarget?: string
            })
          : {}
        return decoded.linkTarget || path
      }),
      Effect.catchIf(isDockerNotFound, () => Effect.succeed(null))
    )
  }

  /**
   * A path in the container's filesystem as Docker archives it, a tar
   * stream read as it arrives (`GET /containers/{id}/archive`). It answers
   * for a container that was only created, setting up its mounts for the
   * read. The stream ends with the archive; destroy it to stop early.
   */
  containerArchive(
    reference: string,
    path: string
  ): Effect.Effect<Readable, DockerEngineError> {
    const operation = "GET /containers/{id}/archive"
    const socketPath = this.socketPath
    return Effect.callback<Readable, DockerEngineError>((resume) => {
      const call = request({
        agent,
        method: "GET",
        path: `/containers/${segment(reference)}/archive${query({ path })}`,
        socketPath,
      })
      let settled = false
      const fail = (
        reason: string,
        details: { cause?: unknown; status?: number } = {}
      ) => {
        if (settled) return
        settled = true
        call.destroy()
        resume(
          Effect.fail(new DockerEngineError({ operation, reason, ...details }))
        )
      }
      call.on("response", (response) => {
        const status = response.statusCode ?? 500
        if (status < 400) {
          settled = true
          resume(Effect.succeed(response))
          return
        }
        Effect.runFork(
          Effect.tryPromise(() => readErrorBody(response)).pipe(
            Effect.match({
              onFailure: (cause) =>
                fail(`Docker closed ${operation} early`, { cause }),
              onSuccess: (body) =>
                fail(
                  `Error response from daemon: ${daemonMessage(body, status)}`,
                  { status }
                ),
            })
          )
        )
      })
      call.on("error", (cause) =>
        fail(transportFailure(cause, socketPath, operation), { cause })
      )
      call.end()
      return Effect.sync(() => {
        if (!settled) {
          settled = true
          call.destroy()
        }
      })
    })
  }

  /**
   * Extracts a tar stream at a path in the container's filesystem, as Docker
   * does, with each entry's owner, mode, and extended attributes
   * (`PUT /containers/{id}/archive`). The path must exist. It works on a
   * container that was only created.
   */
  putContainerArchive(
    reference: string,
    path: string,
    archive: Readable
  ): Effect.Effect<void, DockerEngineError> {
    const operation = "PUT /containers/{id}/archive"
    const socketPath = this.socketPath
    return Effect.callback<void, DockerEngineError>((resume) => {
      const call = request({
        agent,
        headers: { "Content-Type": "application/x-tar" },
        method: "PUT",
        path: `/containers/${segment(reference)}/archive${query({
          noOverwriteDirNonDir: true,
          path,
        })}`,
        socketPath,
      })
      let settled = false
      const settle = (result: Effect.Effect<void, DockerEngineError>) => {
        if (settled) return
        settled = true
        resume(result)
      }
      const fail = (
        reason: string,
        details: { cause?: unknown; status?: number } = {}
      ) => {
        archive.unpipe(call)
        call.destroy()
        settle(
          Effect.fail(new DockerEngineError({ operation, reason, ...details }))
        )
      }
      call.on("response", (response) => {
        const status = response.statusCode ?? 500
        Effect.runFork(
          Effect.tryPromise(() => readErrorBody(response)).pipe(
            Effect.match({
              onFailure: (cause) =>
                fail(`Docker closed ${operation} early`, { cause }),
              onSuccess: (body) =>
                status < 400
                  ? settle(Effect.void)
                  : fail(
                      `Error response from daemon: ${daemonMessage(body, status)}`,
                      { status }
                    ),
            })
          )
        )
      })
      call.on("error", (cause) =>
        fail(transportFailure(cause, socketPath, operation), { cause })
      )
      archive.once("error", (cause) =>
        fail(`The archive for ${operation} failed: ${cause.message}`, { cause })
      )
      archive.pipe(call)
      return Effect.sync(() => {
        if (settled) return
        settled = true
        archive.unpipe(call)
        call.destroy()
      })
    })
  }

  /** `docker logs --timestamps`, read whole into stdout and stderr. */
  containerLogs(
    reference: string,
    options: DockerLogOptions & {
      readonly maxBytes?: number
      readonly timeout?: number
    }
  ): Effect.Effect<DockerOutput, DockerEngineError> {
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
    const output = outputCollector(
      maxBytes,
      `Docker's logs for ${reference} exceeded ${maxBytes} bytes`
    )
    return this.#exchange({
      method: "GET",
      onData: demultiplexer(options.tty, output.add),
      path: logsPath(reference, options, false),
      timeout: options.timeout,
    }).pipe(Effect.map(output.read))
  }

  /**
   * Hands each line of a container's logs to `onLine` as it arrives, so logs
   * of any size are read without holding all of them. With `follow`, lines
   * keep arriving until the container stops or the effect is interrupted.
   */
  containerLogLines(
    reference: string,
    options: DockerLogOptions & {
      readonly follow?: boolean
      readonly timeout?: number | null
    },
    onLine: (line: string) => void
  ): Effect.Effect<void, DockerEngineError> {
    const stdout = lineReader(onLine)
    const stderr = lineReader(onLine)
    return this.#exchange({
      method: "GET",
      onData: demultiplexer(options.tty, (stream, payload) =>
        (stream === "stderr" ? stderr : stdout).read(payload)
      ),
      path: logsPath(reference, options, options.follow ?? false),
      timeout: options.timeout,
    }).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          stdout.flush()
          stderr.flush()
        })
      ),
      Effect.asVoid
    )
  }

  /**
   * Runs a process in a running container and returns its output, failing
   * when it exits with a non-zero code, as `docker exec` (without `-i`).
   */
  exec(
    reference: string,
    command: ReadonlyArray<string>,
    options: { readonly timeout?: number } = {}
  ): Effect.Effect<DockerOutput, DockerEngineError> {
    const operation = `exec ${command[0] ?? ""} in ${reference}`
    const run = Effect.gen({ self: this }, function* () {
      const created = yield* this.createExec(reference, {
        AttachStderr: true,
        AttachStdin: false,
        AttachStdout: true,
        Cmd: command,
        Tty: false,
      })
      const collected = outputCollector(
        DEFAULT_MAX_BYTES,
        `The output of ${command[0] ?? "exec"} exceeded ${DEFAULT_MAX_BYTES} bytes`
      )
      yield* this.#exchange({
        body: { Detach: false, Tty: false },
        method: "POST",
        onData: demultiplexer(false, collected.add),
        path: `/exec/${segment(created.Id)}/start`,
        timeout: null,
      })
      const output = collected.read()
      const exitCode = yield* this.#execExitCode(created.Id)
      if (exitCode !== 0) {
        const detail = output.stderr.trim() || output.stdout.trim()
        return yield* new DockerEngineError({
          operation,
          reason: `${command[0] ?? "exec"} exited with code ${exitCode}${detail ? `: ${detail}` : ""}`,
        })
      }
      return output
    })
    return withTimeout(run, options.timeout ?? DEFAULT_TIMEOUT_MS, operation)
  }

  /** Creates a process to start later; `body` is Docker's exec config. */
  createExec(
    reference: string,
    body: unknown
  ): Effect.Effect<{ readonly Id: string }, DockerEngineError> {
    return this.#json({
      body,
      method: "POST",
      path: `/containers/${segment(reference)}/exec`,
      timeout: 10_000,
    })
  }

  /** Starts a created process without waiting for or reading it. */
  startDetachedExec(id: string): Effect.Effect<void, DockerEngineError> {
    return this.#empty({
      body: { Detach: true },
      method: "POST",
      path: `/exec/${segment(id)}/start`,
      timeout: 10_000,
    })
  }

  /**
   * Starts a process in a running container and streams its stdio, as
   * `docker exec [-i]`: stdout and stderr arrive as they are written, and
   * ending `stdin` closes the process's input. Closing the connection with
   * `kill()` is what stopping the CLI did; the process sees its input and
   * output close.
   */
  execProcess(
    reference: string,
    command: ReadonlyArray<string>,
    options: {
      readonly env?: ReadonlyArray<string>
      /** Attaches stdin, as `-i`. */
      readonly stdin?: boolean
      readonly user?: string
    } = {}
  ): Effect.Effect<DockerExecProcess, DockerEngineError> {
    return Effect.gen({ self: this }, function* () {
      const created = yield* this.createExec(reference, {
        AttachStderr: true,
        AttachStdin: options.stdin ?? false,
        AttachStdout: true,
        Cmd: command,
        ...(options.env?.length && { Env: options.env }),
        Tty: false,
        ...(options.user && { User: options.user }),
      })
      return yield* this.startExecProcess(created.Id, {
        program: command[0] ?? "exec",
        stdin: options.stdin ?? false,
      })
    })
  }

  /**
   * Starts a process `createExec` made without a TTY and streams its stdio,
   * as `execProcess` does. A failure carrying the daemon's `status` means
   * Docker refused to start it; one without may have started it.
   */
  startExecProcess(
    id: string,
    options: { readonly program: string; readonly stdin: boolean }
  ): Effect.Effect<DockerExecProcess, DockerEngineError> {
    return this.hijack(`/exec/${segment(id)}/start`, {
      Detach: false,
      Tty: false,
    }).pipe(
      Effect.map(
        (socket) =>
          new DockerExecProcess(
            socket,
            options.stdin,
            this.#execExitCode(id),
            options.program
          )
      )
    )
  }

  /**
   * Runs a process with `input` on its stdin and returns its output, failing
   * with its stderr when it exits with a non-zero code, as
   * `docker exec -i … <<< input`.
   */
  execWithInput(
    reference: string,
    command: ReadonlyArray<string>,
    options: {
      readonly env?: ReadonlyArray<string>
      readonly input?: string | Uint8Array
      readonly maxOutputBytes: number
      /** Why output past `maxOutputBytes` failed. */
      readonly overflow: string
      readonly timeout: number
      readonly user?: string
    }
  ): Effect.Effect<DockerOutput, DockerEngineError> {
    const program = command[0] ?? "exec"
    const operation = `exec ${program} in ${reference}`
    const run = Effect.acquireUseRelease(
      this.execProcess(reference, command, {
        env: options.env,
        stdin: true,
        user: options.user,
      }),
      (process) =>
        completeWithInput(process, {
          input: options.input,
          maxOutputBytes: options.maxOutputBytes,
          operation,
          overflow: options.overflow,
        }),
      (process) => Effect.sync(() => process.kill())
    )
    return withTimeout(run, options.timeout, operation)
  }

  /**
   * Sends `POST path` asking Docker to upgrade the connection, as attach and
   * exec start do, and returns the raw connection once it has.
   */
  hijack(
    path: string,
    body?: unknown,
    options: { readonly timeout?: number } = {}
  ): Effect.Effect<Duplex, DockerEngineError> {
    const operation = `POST ${path.split("?")[0] ?? path}`
    const socketPath = this.socketPath
    return Effect.callback<Duplex, DockerEngineError>((resume) => {
      const encoded =
        body === undefined ? undefined : Buffer.from(JSON.stringify(body))
      const call = request({
        headers: {
          Connection: "Upgrade",
          Upgrade: "tcp",
          ...(encoded && {
            "Content-Length": String(encoded.byteLength),
            "Content-Type": "application/json",
          }),
        },
        method: "POST",
        path,
        socketPath,
      })
      let settled = false
      const fail = (
        reason: string,
        details: { cause?: unknown; status?: number } = {}
      ) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        call.destroy()
        resume(
          Effect.fail(new DockerEngineError({ operation, reason, ...details }))
        )
      }
      const timeout = options.timeout ?? 10_000
      const timer = setTimeout(
        () => fail(`Docker did not start ${operation} within ${timeout} ms`),
        timeout
      )
      call.on("upgrade", (_response, socket, head) => {
        if (settled) {
          socket.destroy()
          return
        }
        settled = true
        clearTimeout(timer)
        // Output that came in the same packet as the upgrade response.
        if (head.length > 0) socket.unshift(head)
        resume(Effect.succeed(socket))
      })
      call.on("response", (response) => {
        const status = response.statusCode ?? 500
        const chunks: Array<Buffer> = []
        response.on("data", (chunk: Buffer) => chunks.push(chunk))
        response.on("end", () =>
          fail(
            status >= 400
              ? `Error response from daemon: ${daemonMessage(Buffer.concat(chunks), status)}`
              : `Docker answered ${operation} without upgrading the connection`,
            { status }
          )
        )
      })
      call.on("error", (cause) =>
        fail(transportFailure(cause, socketPath, operation), { cause })
      )
      call.end(encoded)
      return Effect.sync(() => {
        settled = true
        clearTimeout(timer)
        call.destroy()
      })
    })
  }

  resizeExec(
    id: string,
    size: { readonly columns: number; readonly rows: number }
  ): Effect.Effect<void, DockerEngineError> {
    return this.#empty({
      method: "POST",
      path: `/exec/${segment(id)}/resize${query({ h: size.rows, w: size.columns })}`,
      timeout: 10_000,
    })
  }

  // `Pid` stays 0 for an exec Docker couldn't start, such as one whose
  // program the container doesn't have.
  inspectExec(id: string): Effect.Effect<
    {
      readonly ExitCode: number | null
      readonly Pid: number
      readonly Running: boolean
    },
    DockerEngineError
  > {
    return this.#json({
      method: "GET",
      path: `/exec/${segment(id)}/json`,
      timeout: 10_000,
    })
  }

  // The output ends as the process exits; Docker records its code just
  // after, which can take a while on a busy host.
  #execExitCode(id: string): Effect.Effect<number, DockerEngineError> {
    const inspect = this.#json<{
      readonly ExitCode: number | null
      readonly Running: boolean
    }>({ method: "GET", path: `/exec/${segment(id)}/json` })
    return Effect.gen(function* () {
      let waited = 0
      for (let delay = 25; ; delay = Math.min(delay * 2, 500)) {
        const exec = yield* inspect
        if (!exec.Running && exec.ExitCode !== null) return exec.ExitCode
        if (waited >= EXIT_CODE_WAIT_MS) {
          return yield* new DockerEngineError({
            operation: "GET /exec/{id}/json",
            reason: `Docker didn't report the exit code of exec ${id.slice(0, 12)} within ${EXIT_CODE_WAIT_MS} ms`,
          })
        }
        yield* Effect.sleep(delay)
        waited += delay
      }
    })
  }

  // --------------------------------------------------------------- networks

  listNetworks(
    options: { readonly filters?: DockerFilters } = {}
  ): Effect.Effect<ReadonlyArray<DockerNetwork>, DockerEngineError> {
    return this.#json({
      method: "GET",
      // Thousands of bridges with labels can exceed the usual 4 MiB.
      maxBytes: 32 * 1024 * 1024,
      path: `/networks${query({
        filters: options.filters && JSON.stringify(options.filters),
      })}`,
    })
  }

  inspectNetwork(
    reference: string
  ): Effect.Effect<DockerNetwork, DockerEngineError> {
    return this.#json({
      method: "GET",
      path: `/networks/${segment(reference)}`,
    })
  }

  /** `docker network connect [--alias …] [--ip …] <network> <container>`. */
  connectNetwork(
    network: string,
    container: string,
    endpoint: {
      readonly aliases?: ReadonlyArray<string>
      readonly ipv4Address?: string
    } = {}
  ): Effect.Effect<void, DockerEngineError> {
    return this.#empty({
      body: {
        Container: container,
        EndpointConfig: {
          ...(endpoint.aliases?.length && { Aliases: endpoint.aliases }),
          ...(endpoint.ipv4Address && {
            IPAMConfig: { IPv4Address: endpoint.ipv4Address },
          }),
        },
      },
      method: "POST",
      path: `/networks/${segment(network)}/connect`,
    })
  }

  disconnectNetwork(
    network: string,
    container: string,
    options: { readonly force?: boolean } = {}
  ): Effect.Effect<void, DockerEngineError> {
    return this.#empty({
      body: { Container: container, Force: options.force ?? false },
      method: "POST",
      path: `/networks/${segment(network)}/disconnect`,
    })
  }

  /** A bridge network. */
  createNetwork(options: {
    readonly name: string
    readonly internal?: boolean
    readonly labels?: Readonly<Record<string, string>>
    readonly subnet?: string
    /** Docker picks an IPv6 subnet for it too. */
    readonly ipv6?: boolean
  }): Effect.Effect<{ readonly Id: string }, DockerEngineError> {
    return this.#json({
      body: {
        ...(options.ipv6 && { EnableIPv6: true }),
        Internal: options.internal ?? false,
        Labels: { ...options.labels },
        Name: options.name,
        ...(options.subnet && {
          IPAM: { Config: [{ Subnet: options.subnet }] },
        }),
      },
      method: "POST",
      path: "/networks/create",
    })
  }

  removeNetwork(reference: string): Effect.Effect<void, DockerEngineError> {
    return this.#empty({
      method: "DELETE",
      path: `/networks/${segment(reference)}`,
    })
  }

  // ------------------------------------------------------- volumes, images

  listVolumes(
    options: { readonly filters?: DockerFilters } = {}
  ): Effect.Effect<ReadonlyArray<DockerVolume>, DockerEngineError> {
    return this.#json<{
      readonly Volumes: ReadonlyArray<DockerVolume> | null
    }>({
      method: "GET",
      path: `/volumes${query({
        filters: options.filters && JSON.stringify(options.filters),
      })}`,
    }).pipe(Effect.map((answer) => answer.Volumes ?? []))
  }

  /**
   * A local volume. Docker answers with the existing volume when one has the
   * name.
   */
  createVolume(options: {
    readonly name: string
    readonly labels?: Readonly<Record<string, string>>
  }): Effect.Effect<DockerVolume, DockerEngineError> {
    return this.#json({
      body: {
        Labels: { ...options.labels },
        Name: options.name,
      },
      method: "POST",
      path: "/volumes/create",
    })
  }

  /**
   * How much each volume holds, as `docker system df -v`. Docker walks every
   * volume to answer, so ask only when someone wants the figure.
   */
  volumeUsage(
    options: { readonly timeout?: number } = {}
  ): Effect.Effect<ReadonlyArray<DockerVolumeUsage>, DockerEngineError> {
    return this.#json<{
      readonly Volumes?: ReadonlyArray<DockerVolumeUsage> | null
    }>({
      method: "GET",
      path: `/system/df${query({ type: "volume" })}`,
      timeout: options.timeout,
    }).pipe(Effect.map((answer) => answer.Volumes ?? []))
  }

  /**
   * Images and BuildKit's cache, as `docker system df -v` counts them: each
   * image with what it shares with others. Volumes are left out, since
   * Docker walks each to measure it.
   */
  imageDiskUsage(options: { readonly timeout?: number } = {}): Effect.Effect<
    {
      readonly BuildCache?: ReadonlyArray<DockerBuildCacheRecord> | null
      readonly Images?: ReadonlyArray<DockerImageSummary> | null
      // Every image's layers, counted once.
      readonly LayersSize?: number
    },
    DockerEngineError
  > {
    return this.#json({
      method: "GET",
      path: "/system/df?type=image&type=build-cache",
      timeout: options.timeout,
    })
  }

  /**
   * `docker builder prune`: BuildKit's cache that no build is using, of
   * every builder on the daemon, the host's own builds' too.
   */
  pruneBuildCache(bounds?: {
    readonly hours: number
    readonly minFreeBytes: number
  }): Effect.Effect<{ readonly SpaceReclaimed?: number }, DockerEngineError> {
    return this.#json({
      method: "POST",
      path:
        "/build/prune" +
        (bounds
          ? query({
              "min-free-space": bounds.minFreeBytes,
              filters: JSON.stringify({ until: [bounds.hours + "h"] }),
            })
          : ""),
      timeout: 10 * 60_000,
    })
  }

  inspectVolume(name: string): Effect.Effect<DockerVolume, DockerEngineError> {
    return this.#json({ method: "GET", path: `/volumes/${segment(name)}` })
  }

  removeVolume(name: string): Effect.Effect<void, DockerEngineError> {
    return this.#empty({ method: "DELETE", path: `/volumes/${segment(name)}` })
  }

  listImages(
    options: { readonly filters?: DockerFilters } = {}
  ): Effect.Effect<ReadonlyArray<DockerImageSummary>, DockerEngineError> {
    return this.#json({
      method: "GET",
      path: `/images/json${query({
        filters: options.filters && JSON.stringify(options.filters),
      })}`,
    })
  }

  /**
   * Pulls an image, as `docker pull`, with credentials for its registry from
   * `logins`, or else the Docker config file (`./registry-auth.js`). Each progress
   * message goes to `onLine` the way the CLI printed it without a terminal,
   * ending with the image's full reference.
   */
  pullImage(
    image: string,
    options: {
      readonly logins?: ReadonlyArray<RegistryLogin> | undefined
      readonly onLine?: (line: string) => void
      readonly timeout?: number
    } = {}
  ): Effect.Effect<void, DockerEngineError> {
    return Effect.gen({ self: this }, function* () {
      const reference = yield* Effect.try({
        try: () => parseImageReference(image),
        catch: (cause) =>
          new DockerEngineError({
            cause,
            operation: "POST /images/create",
            reason: cause instanceof Error ? cause.message : String(cause),
          }),
      })
      const auth = yield* registryAuthHeader(reference, options.logins)
      const progress = progressReader(options.onLine)
      yield* this.#exchange({
        ...(auth && { headers: { "X-Registry-Auth": auth } }),
        method: "POST",
        onData: progress.read,
        path: `/images/create${query({
          fromImage: repositoryName(reference),
          tag: reference.digest ?? reference.tag ?? "latest",
        })}`,
        timeout: options.timeout ?? 300_000,
      })
      const problem = progress.end()
      if (problem !== undefined) {
        return yield* new DockerEngineError({
          operation: "POST /images/create",
          reason: problem,
        })
      }
      options.onLine?.(normalizedReference(reference))
    })
  }

  /**
   * What `image`'s tag names in its registry now, without pulling it: the
   * digest of its manifest, or its index's for a multi-platform image, as
   * the daemon reads it from the registry with the same credentials a pull
   * sends. Docker Hub doesn't count this against its pull limits.
   */
  distributionDigest(
    image: string,
    logins?: ReadonlyArray<RegistryLogin>
  ): Effect.Effect<string, DockerEngineError> {
    const operation = "GET /distribution/{name}/json"
    return Effect.gen({ self: this }, function* () {
      const reference = yield* Effect.try({
        try: () => parseImageReference(image),
        catch: (cause) =>
          new DockerEngineError({
            cause,
            operation,
            reason: cause instanceof Error ? cause.message : String(cause),
          }),
      })
      const auth = yield* registryAuthHeader(reference, logins)
      const answer = yield* this.#json<{
        Descriptor?: { digest?: unknown }
      } | null>({
        ...(auth && { headers: { "X-Registry-Auth": auth } }),
        method: "GET",
        path: `/distribution/${imageSegment(normalizedReference(reference))}/json`,
        timeout: 20_000,
      })
      const digest = answer?.Descriptor?.digest
      if (!Predicate.isString(digest) || !IMAGE_DIGEST.test(digest)) {
        return yield* new DockerEngineError({
          operation,
          reason: `The registry didn't name a digest for ${image}`,
        })
      }
      return digest
    })
  }

  /**
   * `docker image rm`. Unforced, Docker refuses (409) while any container,
   * even a stopped one, uses the image, or while other tags still name it.
   */
  removeImage(
    reference: string,
    options: { readonly force: boolean }
  ): Effect.Effect<void, DockerEngineError> {
    return this.#empty({
      method: "DELETE",
      path: `/images/${imageSegment(reference)}${query({ force: options.force || undefined })}`,
      timeout: 90_000,
    })
  }

  /** `A` is how the caller reads Docker's answer; nothing checks it. */
  inspectImage<A = DockerImage>(
    image: string
  ): Effect.Effect<A, DockerEngineError> {
    return this.#json({
      method: "GET",
      path: `/images/${imageSegment(image)}/json`,
    })
  }

  /**
   * `docker image tag <source> <reference>`: points `reference`, a name
   * with an optional tag, at the image `source` names.
   */
  tagImage(
    source: string,
    reference: string
  ): Effect.Effect<void, DockerEngineError> {
    const operation = "POST /images/{name}/tag"
    return Effect.try({
      try: () => parseImageReference(reference),
      catch: (cause) =>
        new DockerEngineError({
          cause,
          operation,
          reason: cause instanceof Error ? cause.message : String(cause),
        }),
    }).pipe(
      Effect.flatMap((target) =>
        target.digest === undefined
          ? this.#empty({
              method: "POST",
              path: `/images/${imageSegment(source)}/tag${query({
                repo: repositoryName(target),
                tag: target.tag ?? "latest",
              })}`,
            })
          : Effect.fail(
              new DockerEngineError({
                operation,
                reason: `refusing to create a tag with a digest reference: ${reference}`,
              })
            )
      )
    )
  }

  // ---------------------------------------------------------------- transport

  #empty(exchange: Exchange): Effect.Effect<void, DockerEngineError> {
    return this.#exchange(exchange).pipe(Effect.asVoid)
  }

  #json<A>(exchange: Exchange): Effect.Effect<A, DockerEngineError> {
    return this.#exchange(exchange).pipe(
      Effect.flatMap((body) =>
        Effect.try({
          try: () =>
            (body.length === 0 ? null : JSON.parse(body.toString("utf8"))) as A,
          catch: (cause) =>
            new DockerEngineError({
              cause,
              operation: operationName(exchange),
              reason: `Docker returned an invalid answer to ${operationName(exchange)}`,
            }),
        })
      )
    )
  }

  #exchange(exchange: Exchange): Effect.Effect<Buffer, DockerEngineError> {
    const operation = operationName(exchange)
    const socketPath = this.socketPath
    return Effect.callback<Buffer, DockerEngineError>((resume) => {
      const body =
        exchange.body === undefined
          ? undefined
          : Buffer.from(JSON.stringify(exchange.body))
      const call = request({
        agent,
        headers: {
          ...exchange.headers,
          ...(body && {
            "Content-Length": String(body.byteLength),
            "Content-Type": "application/json",
          }),
        },
        method: exchange.method,
        path: exchange.path,
        socketPath,
      })
      let settled = false
      const settle = (result: Effect.Effect<Buffer, DockerEngineError>) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        resume(result)
      }
      const reject = (
        reason: string,
        details: { cause?: unknown; status?: number } = {}
      ) =>
        settle(
          Effect.fail(new DockerEngineError({ operation, reason, ...details }))
        )
      // Abandons the exchange midway, so its connection is not reused.
      const fail = (reason: string, details?: { cause?: unknown }) => {
        reject(reason, details)
        call.destroy()
      }
      const timeout =
        exchange.timeout === undefined ? DEFAULT_TIMEOUT_MS : exchange.timeout
      const timer =
        timeout === null
          ? undefined
          : setTimeout(
              () =>
                fail(`Docker did not finish ${operation} within ${timeout} ms`),
              timeout
            )

      call.on("response", (response) => {
        const status = response.statusCode ?? 500
        const failed = status >= 400
        if (!failed) exchange.onHeaders?.(response.headers)
        const stream = failed ? undefined : exchange.onData
        const limit = failed
          ? MAX_ERROR_BYTES
          : (exchange.maxBytes ?? DEFAULT_MAX_BYTES)
        const chunks: Array<Buffer> = []
        let size = 0
        response.on("data", (chunk: Buffer) => {
          if (settled) return
          if (stream) {
            const problem = stream(chunk)
            if (problem !== undefined) fail(problem)
            return
          }
          size += chunk.length
          if (size <= limit) chunks.push(chunk)
          else if (!failed)
            fail(`Docker's answer to ${operation} exceeded ${limit} bytes`)
        })
        response.on("end", () => {
          const text = Buffer.concat(chunks)
          if (failed) {
            reject(
              `Error response from daemon: ${daemonMessage(text, status)}`,
              { status }
            )
          } else {
            settle(Effect.succeed(text))
          }
        })
        response.on("error", (cause) =>
          fail(`Docker closed ${operation} early: ${cause.message}`, { cause })
        )
      })
      call.on("error", (cause) =>
        fail(transportFailure(cause, socketPath, operation), { cause })
      )
      call.end(body)
      return Effect.sync(() => {
        settled = true
        if (timer) clearTimeout(timer)
        call.destroy()
      })
    })
  }
}

/**
 * A process started with `execProcess`, or a container attached to before
 * it starts: its stdio over the upgraded connection, multiplexed as Docker
 * sends it without a TTY.
 */
export class DockerExecProcess {
  readonly stdin: Writable
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly #socket: Duplex
  readonly #ended: Promise<Error | null>
  readonly #exitCode: Effect.Effect<number, DockerEngineError>
  /** What runs, for messages. */
  readonly program: string
  #killed = false

  constructor(
    socket: Duplex,
    attachStdin: boolean,
    exitCode: Effect.Effect<number, DockerEngineError>,
    program: string
  ) {
    this.#socket = socket
    this.#exitCode = exitCode
    this.program = program
    this.stdin = new Writable({
      // Input the process can no longer read (it exited, or its connection
      // closed) is dropped: what happened to the process is reported by its
      // output and exit code, not as a write error.
      write: (chunk: Buffer, _encoding, callback) => {
        if (!attachStdin || socket.destroyed || !socket.writable) callback()
        else socket.write(chunk, () => callback())
      },
      // Half-closes the connection: Docker closes the process's stdin and
      // keeps sending its output.
      final: (callback) => {
        if (!socket.destroyed) socket.end()
        callback()
      },
    })
    // How the process failed reaches callers through `exitCode`, and through
    // the streams to those that pipe or write them; a stream nobody listens
    // to failing must not become an uncaught error that stops the Relay.
    for (const stream of [this.stdin, this.stdout, this.stderr]) {
      stream.on("error", ignoreStreamError)
    }
    // Reading waits for whichever reader is behind.
    const behind = new Set<PassThrough>()
    const demultiplex = demultiplexer(false, (stream, payload) => {
      const target = stream === "stderr" ? this.stderr : this.stdout
      if (target.write(payload) || behind.has(target)) return
      behind.add(target)
      socket.pause()
      target.once("drain", () => {
        behind.delete(target)
        if (behind.size === 0) socket.resume()
      })
    })
    this.#ended = new Promise((resolve) => {
      let failure: Error | null = null
      socket.on("data", (chunk: Buffer) => {
        const problem = demultiplex(chunk)
        if (problem !== undefined) {
          failure = new Error(problem)
          socket.destroy()
        }
      })
      socket.on("error", (cause: Error) => {
        failure ??= cause
      })
      socket.once("close", () => {
        // A process that stops before reading all of its input stops its
        // writer too, instead of having the rest read for nothing.
        if (attachStdin && !this.stdin.writableFinished) {
          this.stdin.destroy(
            new Error(`${program} stopped before reading all of its input`)
          )
        }
        const error = this.#killed ? null : failure
        if (error) {
          this.stdout.destroy(error)
          this.stderr.destroy(error)
        } else {
          this.stdout.end()
          this.stderr.end()
        }
        resolve(error)
      })
    })
  }

  /**
   * The process's exit code, once its output has ended; -1 after `kill()`,
   * which leaves the process to notice its closed stdio.
   */
  get exitCode(): Effect.Effect<number, DockerEngineError> {
    const operation = `exec ${this.program}`
    return Effect.promise(() => this.#ended).pipe(
      Effect.flatMap((failure) =>
        this.#killed
          ? Effect.succeed(-1)
          : failure
            ? Effect.fail(
                new DockerEngineError({
                  cause: failure,
                  operation,
                  reason: `Docker closed ${operation} early: ${failure.message}`,
                })
              )
            : this.#exitCode
      )
    )
  }

  /**
   * Waits for `exitCode`, for stream-based callers, killing the process when
   * it takes longer than `timeout` or `signal` aborts (failing with its
   * reason).
   */
  async waitFor(options: {
    readonly signal?: AbortSignal
    readonly timeout: number
    readonly timedOut: string
  }): Promise<number> {
    const { signal } = options
    const exited = this.exitCode.pipe(
      Effect.mapError((cause): unknown => cause),
      Effect.timeoutOrElse({
        duration: options.timeout,
        orElse: () => Effect.fail<unknown>(new Error(options.timedOut)),
      })
    )
    const outcome = await Effect.runPromise(
      Effect.result(
        (signal ? Effect.raceFirst(exited, aborted(signal)) : exited).pipe(
          Effect.tapError(() => Effect.sync(() => this.kill()))
        )
      )
    )
    if (Result.isFailure(outcome)) throw outcome.failure
    return outcome.success
  }

  /**
   * Closes the connection, as stopping a `docker exec` client did. Returns
   * whether that stopped the process, rather than it having ended already.
   */
  kill(): boolean {
    if (this.#socket.destroyed) return false
    this.#killed = true
    this.#socket.destroy()
    return true
  }
}

/**
 * Streams input into a process (`input` pipes into its stdin) and waits for
 * it to exit (`exited`). A process that fails on its own, such as a database
 * client rejecting the input, reports its error rather than the input's
 * stream; input that fails first stops the process and reports its own.
 */
export async function streamIntoProcess(
  process: DockerExecProcess,
  input: () => Promise<void>,
  exited: () => Promise<void>
): Promise<void> {
  const settle = (run: () => Promise<void>) =>
    Effect.runPromise(
      Effect.result(Effect.tryPromise({ try: run, catch: (cause) => cause }))
    )
  const finished = settle(exited)
  const piped = await settle(input)
  const stopped = Result.isFailure(piped) && process.kill()
  const outcome = await finished
  if (Result.isFailure(piped) && stopped) throw piped.failure
  if (Result.isFailure(outcome)) throw outcome.failure
  if (Result.isFailure(piped)) throw piped.failure
}

/**
 * Writes `input` to a process's stdin, closes it, and returns the process's
 * output once it exits, failing with its stderr when it exits with a
 * non-zero code, as a CLI client run with `-i` reported it.
 */
export function completeWithInput(
  process: DockerExecProcess,
  options: {
    readonly input?: string | Uint8Array
    readonly maxOutputBytes: number
    readonly operation: string
    /** Why output past `maxOutputBytes` failed. */
    readonly overflow: string
  }
): Effect.Effect<DockerOutput, DockerEngineError> {
  const { operation } = options
  return Effect.gen(function* () {
    const output = outputCollector(options.maxOutputBytes, options.overflow)
    let overflow: string | undefined
    const collect = (stream: "stderr" | "stdout") => (chunk: Buffer) => {
      if (overflow !== undefined) return
      overflow = output.add(stream, chunk)
      if (overflow !== undefined) process.kill()
    }
    process.stdout.on("data", collect("stdout"))
    process.stderr.on("data", collect("stderr"))
    // A process that exits without reading its input isn't an error.
    process.stdin.on("error", () => undefined)
    process.stdin.end(options.input ?? "")
    const exitCode = yield* process.exitCode
    if (overflow !== undefined) {
      return yield* new DockerEngineError({ operation, reason: overflow })
    }
    const result = output.read()
    if (exitCode !== 0) {
      return yield* new DockerEngineError({
        operation,
        reason:
          result.stderr.trim() ||
          `${process.program} exited with code ${exitCode}`,
      })
    }
    return result
  })
}

// Fails with the signal's reason once it aborts.
function aborted(signal: AbortSignal): Effect.Effect<never, unknown> {
  return Effect.callback<never, unknown>((resume) => {
    const abort = () => resume(Effect.fail(signal.reason))
    if (signal.aborted) {
      abort()
      return
    }
    signal.addEventListener("abort", abort, { once: true })
    return Effect.sync(() => signal.removeEventListener("abort", abort))
  })
}

export function isDockerNotFound(cause: unknown): boolean {
  return cause instanceof DockerEngineError && cause.status === 404
}

/** Container names as `docker ps` prints them, without the leading slash. */
export function containerName(container: {
  readonly Names: ReadonlyArray<string>
}): string {
  return (container.Names[0] ?? "").replace(/^\//u, "")
}

/**
 * `docker logs --since` converts RFC 3339 times to Unix seconds with
 * nanoseconds; the API only takes the latter.
 */
export function dockerTimestamp(value: string): string {
  const match = /^(.+T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/u.exec(
    value
  )
  const seconds = match ? Date.parse(`${match[1]}${match[3]}`) : Number.NaN
  if (match && Number.isFinite(seconds)) {
    const nanoseconds = (match[2] ?? "").slice(0, 9).padEnd(9, "0")
    return `${Math.floor(seconds / 1_000)}.${nanoseconds}`
  }
  // Any other form JavaScript reads, to the millisecond.
  const milliseconds = Date.parse(value)
  if (!Number.isFinite(milliseconds)) {
    throw new Error(`Invalid Docker timestamp ${value}`)
  }
  const remainder = ((milliseconds % 1_000) + 1_000) % 1_000
  return `${Math.floor(milliseconds / 1_000)}.${String(remainder * 1_000_000).padStart(9, "0")}`
}

/**
 * Reads Docker's JSON progress stream (pulls, builds, pushes) a line at a
 * time, handing each message to `onLine` as the CLI printed it without a
 * terminal. Repeated progress updates for one layer are printed once. An
 * error Docker reports within the stream ends it with its message.
 */
function progressReader(onLine: ((line: string) => void) | undefined) {
  let problem: string | undefined
  const printed = new Set<string>()
  const lines = lineReader((line) => {
    if (problem !== undefined || !line.trim()) return
    const parsed = Result.getOrUndefined(
      Result.try((): unknown => JSON.parse(line))
    )
    if (!Predicate.isObject(parsed)) return
    const message = parsed as Record<string, unknown>
    const text = (value: unknown) =>
      Predicate.isString(value) ? value : undefined
    const detail = Predicate.isObject(message.errorDetail)
      ? (message.errorDetail as Record<string, unknown>)
      : undefined
    const error = text(detail?.message) ?? text(message.error)
    if (error !== undefined) {
      problem = error
      return
    }
    const stream = text(message.stream)
    if (stream !== undefined) {
      for (const part of stream.split("\n")) {
        if (part.trim()) onLine?.(part.replace(/\r$/u, ""))
      }
      return
    }
    const status = text(message.status)
    if (status === undefined) return
    const id = text(message.id)
    const progress = message.progressDetail
    if (Predicate.isObject(progress) && Object.keys(progress).length > 0) {
      const key = `${id ?? ""}\u0000${status}`
      if (printed.has(key)) return
      printed.add(key)
    }
    onLine?.(id ? `${id}: ${status}` : status)
  })
  return {
    end: (): string | undefined => {
      lines.flush()
      return problem
    },
    read: (chunk: Buffer): string | undefined => {
      lines.read(chunk)
      return problem
    },
  }
}

function logsPath(
  reference: string,
  options: DockerLogOptions,
  follow: boolean
): string {
  return `/containers/${segment(reference)}/logs${query({
    follow,
    since: options.since && dockerTimestamp(options.since),
    stderr: true,
    stdout: true,
    tail: options.tail ?? "all",
    timestamps: true,
    until: options.until && dockerTimestamp(options.until),
  })}`
}

function withTimeout<A>(
  effect: Effect.Effect<A, DockerEngineError>,
  timeout: number,
  operation: string
): Effect.Effect<A, DockerEngineError> {
  return effect.pipe(
    Effect.timeoutOrElse({
      duration: timeout,
      orElse: () =>
        Effect.fail(
          new DockerEngineError({
            operation,
            reason: `Docker did not finish ${operation} within ${timeout} ms`,
          })
        ),
    })
  )
}

function ignoreStreamError() {}

/**
 * Splits a non-TTY stream into stdout and stderr: each frame is a stream byte,
 * three zero bytes, a big-endian payload length, then the payload. A reason
 * returned by `onFrame`, or an error frame, abandons the stream.
 */
function demultiplexer(
  tty: boolean,
  onFrame: (
    stream: "stderr" | "stdout",
    payload: Buffer
  ) => string | undefined | void
): (chunk: Buffer) => string | undefined {
  if (tty) return (chunk) => onFrame("stdout", chunk) ?? undefined
  let pending: Buffer = Buffer.alloc(0)
  return (chunk) => {
    pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk])
    while (pending.length >= 8) {
      const length = pending.readUInt32BE(4)
      if (pending.length < 8 + length) break
      const type = pending[0]
      const payload = pending.subarray(8, 8 + length)
      pending = pending.subarray(8 + length)
      // As moby's stdcopy: 0 (stdin) and 1 go to stdout, 2 to stderr, and 3
      // is an error Docker hit after it had already answered 200.
      const problem =
        type === 0 || type === 1
          ? onFrame("stdout", payload)
          : type === 2
            ? onFrame("stderr", payload)
            : type === 3
              ? `Error from daemon in stream: ${payload.toString("utf8").trim()}`
              : `Docker sent an unrecognized stream type ${type}`
      if (problem) return problem
    }
    return undefined
  }
}

/**
 * Holds stdout and stderr up to `maxBytes` together; past it, `add` returns
 * `overflow` so the request stops instead of reading the rest.
 */
function outputCollector(maxBytes: number, overflow: string) {
  const stdout: Array<Buffer> = []
  const stderr: Array<Buffer> = []
  let size = 0
  return {
    add: (stream: "stderr" | "stdout", payload: Buffer) => {
      size += payload.length
      if (size > maxBytes) return overflow
      ;(stream === "stderr" ? stderr : stdout).push(payload)
      return undefined
    },
    read: (): DockerOutput => ({
      stderr: Buffer.concat(stderr).toString("utf8"),
      stdout: Buffer.concat(stdout).toString("utf8"),
    }),
  }
}

function lineReader(onLine: (line: string) => void) {
  // Decoded across chunks, so characters split between them stay whole.
  const decoder = new StringDecoder("utf8")
  let pending = ""
  return {
    flush: () => {
      pending += decoder.end()
      if (pending) onLine(pending)
      pending = ""
    },
    read: (chunk: Buffer) => {
      const lines = (pending + decoder.write(chunk)).split("\n")
      pending = (lines.pop() ?? "").slice(0, MAX_LINE_CHARACTERS)
      for (const line of lines) onLine(line.slice(0, MAX_LINE_CHARACTERS))
    },
  }
}

function operationName(exchange: Exchange): string {
  return `${exchange.method} ${exchange.path.split("?")[0] ?? exchange.path}`
}

// The body Docker answered with, at most an error's worth.
async function readErrorBody(response: Readable): Promise<Buffer> {
  const chunks: Array<Buffer> = []
  let size = 0
  for await (const chunk of response) {
    const buffer = Buffer.from(chunk as Uint8Array)
    size += buffer.length
    if (size <= MAX_ERROR_BYTES) chunks.push(buffer)
  }
  return Buffer.concat(chunks)
}

function daemonMessage(body: Buffer, status: number): string {
  const text = body.toString("utf8").trim()
  // Docker occasionally answers with plain text, such as from a proxy.
  const parsed = Result.getOrUndefined(
    Result.try((): unknown => JSON.parse(text))
  )
  return Predicate.isObject(parsed) &&
    "message" in parsed &&
    Predicate.isString(parsed.message)
    ? parsed.message
    : text || `HTTP ${status}`
}

function transportFailure(
  cause: Error,
  socketPath: string,
  operation: string
): string {
  const code = "code" in cause ? cause.code : undefined
  if (code === "EACCES") {
    return `permission denied while trying to connect to the Docker daemon socket at unix://${socketPath}`
  }
  if (code === "ENOENT" || code === "ECONNREFUSED") {
    return `Cannot connect to the Docker daemon at unix://${socketPath}. Is the docker daemon running?`
  }
  return `Docker request ${operation} failed: ${cause.message}`
}

function segment(value: string): string {
  return encodeURIComponent(value)
}

// Image references keep their registry path, tag, and digest separators.
const IMAGE_DIGEST = /^sha256:[a-f0-9]{64}$/u

function imageSegment(value: string): string {
  return encodeURIComponent(value)
    .replaceAll("%2F", "/")
    .replaceAll("%3A", ":")
    .replaceAll("%40", "@")
}

function query(
  parameters: Record<string, boolean | number | string | undefined>
): string {
  const search = new URLSearchParams()
  for (const [name, value] of Object.entries(parameters)) {
    if (value === undefined) continue
    search.set(
      name,
      typeof value === "boolean" ? (value ? "1" : "0") : String(value)
    )
  }
  const encoded = search.toString()
  return encoded ? `?${encoded}` : ""
}

// Pulls an image Docker doesn't have yet.
export function ensureImage(
  engine: DockerEngine,
  image: string
): Effect.Effect<void, DockerEngineError> {
  return engine.inspectImage(image).pipe(
    Effect.catch(() => engine.pullImage(image, { timeout: 300_000 })),
    Effect.asVoid
  )
}

// The file at the start of a container archive, which holds just the path
// asked for. Each body is read before the entry stream moves on, as
// `Tar.decode` requires, and the whole archive is read so a truncated one
// fails rather than yielding a partial file.
function firstTarFile(
  archive: Buffer,
  maxBytes: number
): Effect.Effect<{ bytes: Buffer; modifiedAt: number }, Error | Tar.TarError> {
  let first: { bytes: Buffer; modifiedAt: number } | undefined
  return Stream.make(new Uint8Array(archive)).pipe(
    Stream.pipeThroughChannel(Tar.decode()),
    Stream.mapEffect((entry) => {
      if (first !== undefined) return Stream.runDrain(entry.body)
      if (entry.header.type !== "File") {
        return Effect.fail(new Error("Path is not a file"))
      }
      if (entry.header.size > maxBytes) {
        return Effect.fail(new Error("File is too large for an icon"))
      }
      return Effect.map(Stream.runCollect(entry.body), (chunks) => {
        const bytes = Bytes.concat(chunks)
        first = {
          bytes: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
          modifiedAt: entry.header.mtime.getTime(),
        }
      })
    }),
    Stream.runDrain,
    Effect.flatMap(() =>
      first === undefined
        ? Effect.fail(new Error("Docker returned an empty archive"))
        : Effect.succeed(first)
    )
  )
}
