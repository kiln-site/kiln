/**
 * Whether each App and database is working, from its containers' health
 * checks, reported to Hearth in every snapshot (docs/health.md). It reads
 * the same listing usage is sampled from, so it asks Docker nothing more
 * than why a container that just turned unhealthy did.
 */
import type { InstanceHealth, InstanceHealthState } from "@workspace/contracts"
import { Effect } from "effect"

import type { RelayConfig } from "./config.js"
import { DATABASE_REPLACED_MARKER } from "./databases.js"
import type { DockerContainerSummary, DockerEngine } from "./docker-engine.js"
import { probeDiagnostic, type ContainerHealth } from "./health-probe.js"
import { instanceIdFrom } from "./instance-keys.js"
import { containerExitedCleanly } from "./power-state.js"
import { APP_SERVICE, relayOwnsLabels } from "./relay-resources.js"

interface ContainerReading {
  readonly reason: string | null
  readonly service: string | null
  readonly state: InstanceHealthState
  /** Whether to ask Docker about it. */
  readonly wrong: boolean
}

// Why a container fails its check says nothing of why it then exits, so each
// is asked about on its own.
const findingKey = ({ Id, State }: DockerContainerSummary) =>
  `${Id}:${State === "running" ? "running" : "exited"}`

interface Asked {
  readonly id: string
  readonly key: string
}

interface InspectedContainer {
  readonly HostConfig?: { readonly RestartPolicy?: { readonly Name?: string } }
  readonly State: {
    readonly Error?: string
    readonly Health?: ContainerHealth
    readonly OOMKilled?: boolean
  }
}

interface ContainerFinding {
  readonly oomKilled: boolean
  readonly reason: string | null
  /** If it isn't running, whether someone stopped it. */
  readonly stopped: boolean
}

// Worst first: what an instance's containers come to together.
const worst: ReadonlyArray<InstanceHealthState> = [
  "down",
  "unhealthy",
  "starting",
  "healthy",
  "stopped",
]

export class WorkloadHealth {
  readonly #config: Pick<RelayConfig, "resourceNamespace">
  readonly #deploying: (appId: string) => boolean
  readonly #engine: Pick<DockerEngine, "inspectContainer">
  #health: ReadonlyArray<InstanceHealth> | null = null
  // What Docker says of each container that looks wrong, by `findingKey`, null
  // until it does.
  readonly #findings = new Map<string, ContainerFinding | null>()

  constructor(
    config: Pick<RelayConfig, "resourceNamespace">,
    engine: Pick<DockerEngine, "inspectContainer">,
    deploying: (appId: string) => boolean
  ) {
    this.#config = config
    this.#deploying = deploying
    this.#engine = engine
  }

  /** What the last listing came to; null before the first. */
  current(): ReadonlyArray<InstanceHealth> | null {
    return this.#health
  }

  /** Reads a listing of every App's and database's containers. */
  observe(listed: ReadonlyArray<DockerContainerSummary>): void {
    const instances = new Map<
      string,
      {
        readonly id: string
        readonly readings: Array<ContainerReading>
        readonly type: "app" | "database"
      }
    >()
    const wrong: Array<Asked> = []
    for (const container of listed) {
      const owner = this.#owner(container)
      if (!owner) continue
      const reading = this.#read(container, owner.service)
      if (reading.wrong)
        wrong.push({ id: container.Id, key: findingKey(container) })
      const key = `${owner.type}:${owner.id}`
      const instance = instances.get(key) ?? { ...owner, readings: [] }
      instance.readings.push(reading)
      instances.set(key, instance)
    }
    this.#look(wrong)
    this.#health = [...instances.values()]
      .map(({ id, readings, type }) => this.#instance(id, type, readings))
      .sort((left, right) => (left.id < right.id ? -1 : 1))
  }

  #instance(
    id: string,
    type: "app" | "database",
    readings: ReadonlyArray<ContainerReading>
  ): InstanceHealth {
    // Its containers come and go until the deployment ends, which says for
    // itself how it went.
    if (type === "app" && this.#deploying(id)) {
      return { id, reason: null, service: null, state: "starting", type }
    }
    const state =
      worst.find((state) =>
        readings.some((reading) => reading.state === state)
      ) ?? "stopped"
    const reading = readings.find((reading) => reading.state === state)
    const wrong = state === "down" || state === "unhealthy"
    const services = new Set(readings.map(({ service }) => service))
    return {
      id,
      reason: wrong ? (reading?.reason ?? null) : null,
      service: wrong && services.size > 1 ? (reading?.service ?? null) : null,
      state,
      type,
    }
  }

  #read(
    container: DockerContainerSummary,
    service: string | null
  ): ContainerReading {
    const { State: state, Status: status = "" } = container
    const reading = (state: InstanceHealthState): ContainerReading => ({
      reason: null,
      service,
      state,
      wrong: false,
    })
    const exitCode = Number(/\((\d+)\)/u.exec(status)?.[1] ?? 0)
    const found = this.#findings.get(findingKey(container))
    switch (state) {
      case "running":
        if (status.includes("(unhealthy)")) {
          return {
            reason: found?.reason ?? "Its health check fails",
            service,
            state: "unhealthy",
            wrong: true,
          }
        }
        // One that keeps exiting is up for seconds between restarts, so its
        // first minute settles nothing.
        return reading(
          !status.includes("(healthy)") &&
            (status.includes("(health: starting)") || /second/u.test(status))
            ? "starting"
            : "healthy"
        )
      case "restarting":
        return {
          reason: `It keeps exiting, with code ${exitCode}`,
          service,
          state: "down",
          wrong: false,
        }
      case "exited":
      case "dead":
        // A kill, which is also how running out of memory ends.
        if (exitCode === 137 && !found)
          return { ...reading("starting"), wrong: true }
        if (containerExitedCleanly(exitCode, found?.oomKilled ?? false))
          return { ...reading("stopped"), wrong: exitCode === 137 }
        return {
          reason: found?.reason ?? `It exited with code ${exitCode}`,
          service,
          // Nothing is known until Docker says whether it was stopped.
          state: !found ? "starting" : found.stopped ? "stopped" : "down",
          wrong: true,
        }
      default:
        return reading(state === "created" ? "stopped" : "starting")
    }
  }

  #owner(container: DockerContainerSummary) {
    const labels = container.Labels ?? {}
    if (!relayOwnsLabels(this.#config, labels)) return null
    const type = labels["kiln.resource.kind"]
    if (type !== "app" && type !== "database") return null
    const id = instanceIdFrom(
      labels[type === "app" ? "kiln.app.id" : "kiln.database.id"]
    )
    // One a change to its database set aside is on its way out.
    const replaced =
      type === "database" &&
      container.Names.some((name) => name.includes(DATABASE_REPLACED_MARKER))
    if (!id || replaced) return null
    return {
      id,
      service:
        type === "app" ? (labels["kiln.app.service"] ?? APP_SERVICE) : null,
      type,
    } as const
  }

  // Asks Docker once about each container something looks wrong with, in the
  // background: the next listing carries it.
  #look(wrong: ReadonlyArray<Asked>): void {
    const keys = new Set(wrong.map(({ key }) => key))
    for (const key of this.#findings.keys()) {
      if (!keys.has(key)) this.#findings.delete(key)
    }
    for (const { id, key } of wrong) {
      if (this.#findings.has(key)) continue
      this.#findings.set(key, null)
      Effect.runFork(
        this.#engine.inspectContainer<InspectedContainer>(id).pipe(
          Effect.map((inspected) => {
            if (this.#findings.has(key))
              this.#findings.set(key, finding(inspected))
          }),
          // Looked at again with the next listing.
          Effect.catch(() => Effect.sync(() => this.#findings.delete(key)))
        )
      )
    }
  }
}

function finding({ HostConfig, State }: InspectedContainer): ContainerFinding {
  const diagnostic = probeDiagnostic(State.Health?.Log?.at(-1)?.Output)
  const restart = HostConfig?.RestartPolicy?.Name
  return {
    oomKilled: State.OOMKilled ?? false,
    reason: State.OOMKilled
      ? "It ran out of memory"
      : diagnostic && `Its health check fails: ${diagnostic}`,
    // Docker brings these back whatever they exit with, so one that stays
    // exited was stopped, unless Docker couldn't start it.
    stopped:
      !State.Error && (restart === "unless-stopped" || restart === "always"),
  }
}
