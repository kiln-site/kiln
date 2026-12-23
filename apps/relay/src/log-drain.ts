/**
 * The Relay's side of the log drain: a collector, Grafana Alloy, that reads
 * the logs of every container on the host from Docker, and the host's own,
 * and sends them where Hearth says. See docs/log-drain.md.
 *
 * Hearth sends the drain when the Relay connects and whenever it changes.
 * The Relay keeps it, so logs go on being sent while Hearth is away and
 * after a restart, and a worker keeps the collector as it says: created,
 * reloaded, or gone. The collector remembers how far it read each container,
 * so an outage at the other end, or replacing the collector, loses nothing
 * Docker still has.
 */
import { createHash } from "node:crypto"
import { mkdir, readFile, rm } from "node:fs/promises"
import { hostname } from "node:os"
import { join } from "node:path"

import {
  relayLogDrainWriteSchema,
  type RelayLogDrain,
  type RelayLogDrainStatus,
  type RelayLogDrainWrite,
} from "@workspace/contracts"
import { Clock, Effect, Latch, Result } from "effect"

import type { RelayConfig } from "./config.js"
import {
  createContainer,
  type ContainerMount,
  type ContainerSpec,
} from "./docker-container-spec.js"
import {
  type DockerContainerInspect,
  type DockerEngine,
  ensureImage,
  isDockerNotFound,
} from "./docker-engine.js"
import { writeFileAtomic } from "./effect/atomic-file.js"
import { RelayRefusalError } from "./effect/errors.js"
import type { HostShell } from "./host-shell.js"
import { physicalKey } from "./instance-keys.js"
import {
  COLLECTOR_CONFIG_DIRECTORY,
  COLLECTOR_DATA_DIRECTORY,
  COLLECTOR_JOURNAL_DIRECTORY,
  COLLECTOR_LOG_DIRECTORY,
  logDrainConfig,
  SYSTEM_LOG_FILES,
  type SystemLogs,
} from "./log-drain-config.js"
import {
  credentialsRefused,
  deliveries,
  judgeDelivery,
  type Deliveries,
} from "./log-drain-delivery.js"
import {
  exclusive,
  laneKeys,
  LaneRejectedError,
  shared,
  type OperationLanes,
} from "./operation-lanes.js"
import { operation, runOperation } from "./operations/operation.js"
import {
  relayOwnerLabels,
  relayOwnsLabels,
  relayResourceNames,
} from "./relay-resources.js"

export const LOG_DRAIN_IMAGE = "grafana/alloy:v1.22.1"

const MARKER_LABEL = "kiln.relay.log-drain"
const SPEC_LABEL = "kiln.relay.log-drain.spec"
const DESTINATION_LABEL = "kiln.relay.log-drain.destination"
const INFRASTRUCTURE_LABEL = "kiln.relay.infrastructure"

const COLLECTOR_ADDRESS = "127.0.0.1:12345"
const CONFIG_FILE = "config.alloy"

// Its own metrics, over bash, as its image has no HTTP client and its port
// is left closed to everything else.
const METRICS_COMMAND = [
  "bash",
  "-c",
  `exec 3<>/dev/tcp/${COLLECTOR_ADDRESS.replace(":", "/")}
printf 'GET /metrics HTTP/1.0\\r\\nHost: localhost\\r\\n\\r\\n' >&3
cat <&3`,
]

// It's asked every minute or more often.
const SILENT_AFTER_MS = 2.5 * 60_000

const SYSTEM_LOGS_RETRY_MS = 60 * 60_000

// journald keeps its journal in the first folder, or in memory in the second
// where the first doesn't exist.
const SYSTEM_LOGS_SCRIPT = `for directory in /var/log/journal /run/log/journal; do
  if [ -n "$(ls -A "$directory" 2>/dev/null)" ]; then
    echo "journal $directory"
    break
  fi
done
for file in ${SYSTEM_LOG_FILES.map((name) => `/var/log/${name}`).join(" ")} /var/log/*.log; do
  if [ -f "$file" ]; then
    echo files
    break
  fi
done`

type Config = Pick<
  RelayConfig,
  | "dataDirectory"
  | "dockerSocket"
  | "installationId"
  | "resourceNamespace"
  | "selfContainer"
  | "serverIdLabel"
>

export interface LogDrainOptions {
  readonly host: Pick<HostShell, "enabled" | "runOnce">
  /** The Relay's data folder, as Docker on the host sees it. */
  readonly hostDataDirectory: () => Promise<string>
  readonly lanes: OperationLanes
  /** What the Relay is called now. */
  readonly relayName: () => string
}

const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32)

const messageOf = (cause: unknown) =>
  cause instanceof Error ? cause.message : String(cause)

export class LogDrain {
  readonly #config: Config
  readonly #engine: DockerEngine
  readonly #options: LogDrainOptions
  readonly #name: string
  readonly #directory: string
  readonly #changed = Latch.makeUnsafe(false)

  /** Undefined until it's read from the Relay's data folder. */
  #saved: RelayLogDrainWrite | null | undefined
  /** Where the host keeps its logs, once it has said. */
  #systemLogs: SystemLogs | null | undefined
  #systemLogsLookAt = 0
  /** The configuration the running collector is known to have. */
  #loaded: string | null = null
  /** The credentials in it. */
  #auth: string | null = null
  /** Why the collector isn't running as it should, if it isn't. */
  #problem: string | null = null
  #delivery: Deliveries | null = null
  #status: Pick<RelayLogDrainStatus, "problem" | "state"> = {
    problem: null,
    state: "waiting",
  }

  // Holding the App it joins the network of, which its deletion takes away.
  readonly #reconcile = operation<{ readonly appId: string | null }>()({
    name: "relay.log-drain.reconcile",
    locks: ({ input: { appId } }) => [
      exclusive(laneKeys.logDrain),
      ...(appId === null ? [] : [shared(laneKeys.app(appId))]),
    ],
    run: ({ input }) => this.#apply(input.appId),
  })
  readonly #retire = operation<void>()({
    name: "relay.log-drain.retire",
    locks: () => [exclusive(laneKeys.logDrain)],
    run: () => this.#retireMoved(),
  })

  constructor(config: Config, engine: DockerEngine, options: LogDrainOptions) {
    this.#config = config
    this.#engine = engine
    this.#options = options
    this.#name = relayResourceNames(config).logDrain
    this.#directory = join(config.dataDirectory, "log-drain")
  }

  /**
   * Keeps what Hearth sent and leaves the worker to act on it: a first
   * collector's image takes longer to download than Hearth waits. The caller
   * holds the drain's lane.
   */
  readonly write = Effect.fn("LogDrain.write")(
    { self: this },
    function* (this: LogDrain, input: RelayLogDrainWrite) {
      if (input.installationId !== this.#config.installationId) {
        return yield* new RelayRefusalError({
          code: "operation_refused",
          message:
            "Only a Hearth of this Relay's installation can set its log drain",
        })
      }
      const saved = yield* this.#read()
      if (JSON.stringify(saved) === JSON.stringify(input)) return
      const wanted = yield* this.#wanted()
      if (input.keep !== null && wanted?.configuration === input.keep) return
      yield* Effect.tryPromise(() =>
        mkdir(this.#directory, { mode: 0o700, recursive: true })
      )
      yield* writeFileAtomic(
        join(this.#directory, "drain.json"),
        `${JSON.stringify(input)}\n`,
        0o600
      )
      this.#saved = input
      if (
        input.drain === null ||
        saved?.drain == null ||
        destinationOf(input.drain) !== destinationOf(saved.drain)
      ) {
        this.#problem = null
      }
      this.#changed.openUnsafe()
    }
  )

  /** Keeps the collector as the drain says, for as long as the Relay runs. */
  readonly run = (): Effect.Effect<never> =>
    this.#pass().pipe(
      Effect.andThen(
        this.#changed.await.pipe(
          Effect.timeoutOption("1 minute"),
          Effect.andThen(this.#changed.close)
        )
      ),
      Effect.forever
    )

  readonly status = Effect.fn("LogDrain.status")(
    { self: this },
    function* (this: LogDrain) {
      const saved = yield* this.#read()
      const { drain } = saved ?? { drain: null }
      const systemLogs: RelayLogDrainStatus["systemLogs"] = !drain?.systemLogs
        ? "off"
        : this.#systemLogs === undefined || this.#systemLogs === null
          ? "unavailable"
          : this.#systemLogs.journal === null
            ? "files"
            : "journal"
      const answer = (
        state: Pick<RelayLogDrainStatus, "problem" | "state">
      ): RelayLogDrainStatus => ({
        dropped: this.#delivery?.dropped ?? 0,
        sent: this.#delivery?.sent ?? 0,
        systemLogs,
        ...state,
      })
      if (!drain) return answer({ problem: null, state: "off" })
      if (this.#problem !== null) {
        return answer({ problem: this.#problem, state: "failing" })
      }
      yield* this.#measure()
      const now = yield* Clock.currentTimeMillis
      return answer(
        this.#delivery && now - this.#delivery.at > SILENT_AFTER_MS
          ? {
              problem: "The collector on this Relay isn’t answering.",
              state: "failing",
            }
          : this.#status
      )
    }
  )

  /** One pass: whatever fails is said in the status and tried again. */
  #pass(): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      const { lanes } = this.#options
      const drain = yield* this.#wanted()
      // First, so nothing more goes where it went before while the new
      // destination waits for an image, or for its App to be deployed.
      if (drain && hasMoved(yield* this.#inspect(), drain)) {
        yield* runOperation(lanes, this.#retire, undefined, { kind: "worker" })
      }
      // Outside the lane, so a change isn't kept waiting on a download.
      if (drain) yield* ensureImage(this.#engine, LOG_DRAIN_IMAGE)
      yield* runOperation(
        lanes,
        this.#reconcile,
        { appId: drain && appOf(drain) },
        { kind: "worker" }
      )
      this.#problem = null
      if (drain) yield* this.#measure()
    }).pipe(
      Effect.catch((cause) =>
        Effect.gen({ self: this }, function* () {
          // Paused, or stopping: the collector goes on as it is.
          if (cause instanceof LaneRejectedError) return
          const problem = messageOf(cause).slice(0, 500)
          if (problem !== this.#problem) {
            yield* Effect.logWarning(
              "Could not set up the log drain's collector",
              cause
            )
          }
          this.#problem = problem
        })
      )
    )
  }

  #read(): Effect.Effect<RelayLogDrainWrite | null> {
    return Effect.gen({ self: this }, function* () {
      if (this.#saved !== undefined) return this.#saved
      const read = yield* Effect.result(
        Effect.tryPromise(() =>
          readFile(join(this.#directory, "drain.json"), "utf8")
        )
      )
      if (Result.isFailure(read)) return (this.#saved = null)
      const parsed = yield* Effect.result(
        Effect.try(() =>
          relayLogDrainWriteSchema.parse(JSON.parse(read.success))
        )
      )
      if (Result.isSuccess(parsed)) return (this.#saved = parsed.success)
      // Hearth sends it again as the Relay connects.
      yield* Effect.logWarning(
        "Could not read the saved log drain",
        parsed.failure
      )
      return (this.#saved = null)
    })
  }

  // One left from another installation isn't this one's to go on with.
  #wanted() {
    return this.#read().pipe(
      Effect.map((saved) =>
        saved?.installationId === this.#config.installationId
          ? saved.drain
          : null
      )
    )
  }

  #inspect() {
    return this.#engine.inspectContainer(this.#name).pipe(
      Effect.catchIf(isDockerNotFound, () => Effect.succeed(null)),
      Effect.flatMap((container) =>
        container &&
        (!relayOwnsLabels(this.#config, container.Config.Labels) ||
          container.Config.Labels?.[MARKER_LABEL] !== "true")
          ? Effect.fail(
              new RelayRefusalError({
                code: "state_conflict",
                message: `A container named ${this.#name} is already there, and isn't Kiln's`,
              })
            )
          : Effect.succeed(container)
      )
    )
  }

  /**
   * Removes the collector. Starting over also takes its credentials and how
   * far it read, so the next one sends everything Docker still has.
   */
  #remove(
    container: DockerContainerInspect,
    { startOver = false }: { readonly startOver?: boolean } = {}
  ) {
    return Effect.gen({ self: this }, function* () {
      // Stopped first, so it sends what it holds and saves its place.
      yield* this.#engine
        .stopContainer(container.Id, { seconds: 10, timeout: 20_000 })
        .pipe(Effect.ignore)
      // While it's still there to say so, in case this is cut short.
      if (startOver) {
        yield* Effect.tryPromise(async () => {
          for (const folder of ["config", "data"]) {
            await rm(join(this.#directory, folder), {
              force: true,
              recursive: true,
            })
          }
        })
      }
      yield* this.#engine.removeContainer(container.Id, { force: true })
    })
  }

  #retireMoved(): Effect.Effect<void, unknown> {
    return Effect.gen({ self: this }, function* () {
      const drain = yield* this.#wanted()
      const existing = yield* this.#inspect()
      if (!drain || !existing || !hasMoved(existing, drain)) return
      yield* this.#remove(existing, { startOver: true })
      this.#forget()
      yield* Effect.logInfo("Removed the last log drain's collector")
    })
  }

  #apply(appId: string | null): Effect.Effect<void, unknown> {
    return Effect.gen({ self: this }, function* () {
      const drain = yield* this.#wanted()
      const existing = yield* this.#inspect()
      // Changed since this pass began, so another is due.
      if (drain && (appOf(drain) !== appId || hasMoved(existing, drain))) return
      if (!drain) {
        if (existing) {
          yield* this.#remove(existing)
          yield* Effect.logInfo("Removed the log drain's collector")
        }
        this.#forget()
        // Its credentials go with it.
        yield* Effect.tryPromise(() =>
          rm(this.#directory, { force: true, recursive: true })
        )
        return
      }

      const network =
        drain.address.kind === "app"
          ? yield* this.#appNetwork(drain.address.appId)
          : null
      const systemLogs = drain.systemLogs ? yield* this.#findSystemLogs() : null
      const text = this.#configuration(drain, systemLogs)
      const spec = yield* this.#spec(drain, systemLogs)
      const directory = join(this.#directory, "config")
      const file = join(directory, CONFIG_FILE)
      const data = join(this.#directory, "data")
      const current = existing?.Config.Labels ?? {}
      const auth = JSON.stringify(drain.auth)
      const reauthorized = this.#auth !== null && this.#auth !== auth
      // What's sent with refused credentials is dropped, so with others it
      // starts over, as it does when it can't say whether any was. Loki keeps
      // one of a line it's sent twice.
      const measured = reauthorized ? yield* this.#measure({ now: true }) : null
      const refused =
        reauthorized && (measured === null || credentialsRefused(measured))
      const replaced =
        existing === null ||
        refused ||
        current[SPEC_LABEL] !== spec.labels?.[SPEC_LABEL]

      if (replaced) {
        if (existing) yield* this.#remove(existing, { startOver: refused })
        this.#forget()
      }
      yield* Effect.tryPromise(async () => {
        await mkdir(directory, { mode: 0o700, recursive: true })
        await mkdir(data, { mode: 0o700, recursive: true })
      })
      if (replaced || this.#loaded !== text) {
        yield* writeFileAtomic(file, text, 0o600)
      }
      if (replaced) yield* createContainer(this.#engine, spec)

      const attached = replaced
        ? []
        : Object.keys(existing?.NetworkSettings?.Networks ?? {})
      if (network !== null && !attached.includes(network)) {
        yield* this.#engine.connectNetwork(network, this.#name)
      }
      if (replaced || !existing?.State.Running) {
        yield* this.#engine.startContainer(this.#name, { timeout: 60_000 })
        yield* Effect.logInfo("Started the log drain's collector")
      } else if (this.#loaded !== text) {
        // It reads its configuration again without stopping. One that hasn't
        // got as far as listening for that is started again with it.
        yield* this.#engine
          .killContainer(this.#name, { signal: "SIGHUP" })
          .pipe(
            Effect.catch(() =>
              this.#engine.restartContainer(this.#name, { seconds: 10 })
            )
          )
      }
      this.#loaded = text
      this.#auth = auth
    })
  }

  #forget(): void {
    this.#loaded = null
    this.#auth = null
    this.#delivery = null
    this.#status = { problem: null, state: "waiting" }
  }

  // An App's network, once it has one: the first deployment makes it.
  #appNetwork(appId: string) {
    const name = relayResourceNames(this.#config).appNetwork(appId)
    return this.#engine.listNetworks().pipe(
      Effect.flatMap((networks) =>
        networks.some(
          (network) =>
            network.Name === name &&
            relayOwnsLabels(this.#config, network.Labels)
        )
          ? Effect.succeed(name)
          : Effect.fail(
              new RelayRefusalError({
                code: "state_conflict",
                message: "The App hasn't been deployed on this Relay yet",
              })
            )
      )
    )
  }

  #findSystemLogs(): Effect.Effect<SystemLogs | null> {
    return Effect.gen({ self: this }, function* () {
      if (this.#systemLogs !== undefined) return this.#systemLogs
      if (!this.#options.host.enabled) return (this.#systemLogs = null)
      const now = yield* Clock.currentTimeMillis
      if (now < this.#systemLogsLookAt) return null
      const answer = yield* Effect.result(
        this.#options.host.runOnce(SYSTEM_LOGS_SCRIPT)
      )
      if (Result.isFailure(answer)) {
        // Some hosts have no shell to ask, and it takes a container each time.
        this.#systemLogsLookAt = now + SYSTEM_LOGS_RETRY_MS
        yield* Effect.logWarning(
          "Could not look for the machine's own logs",
          answer.failure
        )
        return null
      }
      return (this.#systemLogs = parseSystemLogs(answer.success))
    })
  }

  #configuration(drain: RelayLogDrain, systemLogs: SystemLogs | null): string {
    const names = relayResourceNames(this.#config)
    const { address } = drain
    return logDrainConfig({
      containerName: this.#name,
      drain,
      instances: drain.instances.map(({ id, name }) => ({
        id,
        key: physicalKey(id),
        name,
      })),
      installationId: this.#config.installationId,
      relayName: this.#options.relayName(),
      resourceNamespace: this.#config.resourceNamespace,
      self: this.#config.selfContainer ?? hostname(),
      serverIdLabel: this.#config.serverIdLabel,
      systemLogs: systemLogs && {
        ...systemLogs,
        journal: systemLogs.journal && COLLECTOR_JOURNAL_DIRECTORY,
      },
      url:
        address.kind === "app"
          ? `http://${names.appAlias(address.appId, address.service)}:${address.port}`
          : address.url,
    })
  }

  #spec(drain: RelayLogDrain, systemLogs: SystemLogs | null) {
    return Effect.tryPromise(async (): Promise<ContainerSpec> => {
      const host = await this.#options.hostDataDirectory()
      const mounts: Array<ContainerMount> = [
        {
          readOnly: true,
          source: join(host, "log-drain", "config"),
          target: COLLECTOR_CONFIG_DIRECTORY,
          type: "bind",
        },
        {
          source: join(host, "log-drain", "data"),
          target: COLLECTOR_DATA_DIRECTORY,
          type: "bind",
        },
        {
          readOnly: true,
          source: await this.#hostDockerSocket(),
          target: "/var/run/docker.sock",
          type: "bind",
        },
        ...(systemLogs?.journal
          ? [
              {
                readOnly: true,
                source: systemLogs.journal,
                target: COLLECTOR_JOURNAL_DIRECTORY,
                type: "bind" as const,
              },
            ]
          : []),
        ...(systemLogs?.files
          ? [
              {
                readOnly: true,
                source: "/var/log",
                target: COLLECTOR_LOG_DIRECTORY,
                type: "bind" as const,
              },
            ]
          : []),
      ]
      const spec: ContainerSpec = {
        // Log files belong to groups of the host's; the journal is root's.
        capAdd: systemLogs?.files ? ["CAP_DAC_READ_SEARCH"] : [],
        capDrop: ["ALL"],
        command: [
          "run",
          `--server.http.listen-addr=${COLLECTOR_ADDRESS}`,
          `--storage.path=${COLLECTOR_DATA_DIRECTORY}`,
          "--disable-reporting",
          `${COLLECTOR_CONFIG_DIRECTORY}/${CONFIG_FILE}`,
        ],
        env: { GOMEMLIMIT: "400MiB" },
        image: LOG_DRAIN_IMAGE,
        memory: "512m",
        mounts,
        name: this.#name,
        readOnly: true,
        restart: "unless-stopped",
        securityOpt: ["no-new-privileges:true"],
      }
      return {
        ...spec,
        labels: {
          ...relayOwnerLabels(this.#config),
          [DESTINATION_LABEL]: destinationOf(drain),
          [INFRASTRUCTURE_LABEL]: "log-drain",
          [MARKER_LABEL]: "true",
          [SPEC_LABEL]: hash([spec, destinationOf(drain)]),
        },
      }
    })
  }

  // Docker's socket as the Relay was given it, which rootless Docker keeps
  // elsewhere on the host.
  #hostDockerSocket(): Promise<string> {
    const { dockerSocket, selfContainer } = this.#config
    return Effect.runPromise(
      this.#engine.inspectContainer(selfContainer ?? hostname()).pipe(
        Effect.map(
          (relay) =>
            relay.Mounts?.find(
              ({ Destination }) => Destination === dockerSocket
            )?.Source ?? dockerSocket
        ),
        // A Relay outside Docker has the host's own.
        Effect.catchIf(isDockerNotFound, () => Effect.succeed(dockerSocket))
      )
    )
  }

  /**
   * Reads how the collector is getting on, or was a few seconds ago; null
   * when it doesn't say.
   */
  #measure({
    now: fresh = false,
  }: { readonly now?: boolean } = {}): Effect.Effect<Deliveries | null> {
    return Effect.gen({ self: this }, function* () {
      const now = yield* Clock.currentTimeMillis
      const previous = this.#delivery
      if (!fresh && previous && now - previous.at < 3_000) return previous
      const output = yield* this.#engine
        .exec(this.#name, METRICS_COMMAND, { timeout: 10_000 })
        .pipe(Effect.orElseSucceed(() => null))
      // Not up yet, or restarting: the next look says more.
      const measured = output && deliveries(output.stdout, now)
      if (!measured) return null
      const status = judgeDelivery(previous, measured, this.#status)
      if (status.problem !== null && status.problem !== this.#status.problem) {
        yield* Effect.logWarning(
          `Logs aren't reaching the log drain: ${status.problem}`
        )
      }
      this.#delivery = measured
      this.#status = status
      return measured
    })
  }
}

// What makes a drain a different one, whose first logs are everything Docker
// still has. A new credential isn't.
const destinationOf = ({ address, protocol, tenantId }: RelayLogDrain) =>
  hash([address, protocol, tenantId])

const appOf = ({ address }: RelayLogDrain) =>
  address.kind === "app" ? address.appId : null

const hasMoved = (
  collector: DockerContainerInspect | null,
  drain: RelayLogDrain
) =>
  collector !== null &&
  collector.Config.Labels?.[DESTINATION_LABEL] !== destinationOf(drain)

function parseSystemLogs(output: string): SystemLogs | null {
  const found = output.trim().split("\n")
  const journal =
    found
      .find((line) => line.startsWith("journal "))
      ?.slice("journal ".length) ?? null
  const files = found.includes("files")
  return journal !== null || files ? { files, journal } : null
}
