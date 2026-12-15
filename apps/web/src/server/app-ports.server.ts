import { MAXIMUM_APP_PORTS, type AppPort } from "@workspace/contracts"

import {
  appPortFullId,
  appPortId,
  appPortNames,
} from "@/components/network/ports"
import { InvalidRequestError, ResourceNotFoundError } from "@/effect/errors"

// One port an App publishes, added, changed or removed in the list its
// configuration saves, for its Network page and the CLI alike. An App's
// port has no name or ID of its own, so it's named by its public port and
// protocol (`appPortId`).

/** One port to add, change or remove, named as `appPortId` names it. */
export type AppPortChange =
  | { readonly kind: "add"; readonly port: AppPort }
  | {
      readonly kind: "update"
      readonly named: string
      readonly containerPort?: number | undefined
      readonly hostPort?: number | undefined
      readonly protocol?: AppPort["protocol"] | undefined
    }
  | { readonly kind: "remove"; readonly named: string }

/** Its ports with the change made, and the port as it left it. */
export interface AppPortsChanged {
  readonly ports: Array<AppPort>
  /** None once it's removed. */
  readonly port: AppPort | null
  /** False when it already stood as asked. */
  readonly changed: boolean
}

const refused = (message: string) => new InvalidRequestError({ message })

// Where it is in the list, by its public port and protocol, or by its
// public port alone where only one protocol publishes it. Saved more than
// once at one public port and protocol, which can't deploy, each is named
// with its internal port too (`appPortFullId`), so one of them is changed
// or removed and the other kept.
function namedAppPort(ports: ReadonlyArray<AppPort>, named: string): number {
  const full = ports.findIndex((port) => appPortFullId(port) === named)
  if (full !== -1) return full
  const candidates = (at: ReadonlyArray<number>) =>
    [...new Set(at.map((index) => appPortNames(ports)[index]!))].join(", ")
  const exact = ports.flatMap((port, at) =>
    appPortId(port) === named ? [at] : []
  )
  if (exact.length === 1) return exact[0]!
  if (exact.length > 1) {
    throw refused(
      `${named} is published more than once, which can't deploy. Name one with its internal port: ${candidates(exact)}`
    )
  }
  const byHostPort = ports.flatMap((port, at) =>
    String(port.hostPort) === named ? [at] : []
  )
  if (byHostPort.length === 1) return byHostPort[0]!
  if (byHostPort.length > 1) {
    throw refused(
      `Port ${named} is published more than once. Name one: ${candidates(byHostPort)}`
    )
  }
  throw new ResourceNotFoundError({
    message: `This App publishes no port ${named}`,
    resource: "port",
  })
}

/**
 * Its ports with one changed, every other kept as it is. A host port is
 * published once for each protocol, as its Network page's form refuses a
 * second, and an App publishes at most `MAXIMUM_APP_PORTS`.
 */
export function changedAppPorts(
  ports: ReadonlyArray<AppPort>,
  change: AppPortChange
): AppPortsChanged {
  if (change.kind === "remove") {
    const found = namedAppPort(ports, change.named)
    return {
      ports: ports.filter((_port, index) => index !== found),
      port: null,
      changed: true,
    }
  }
  const at = change.kind === "add" ? null : namedAppPort(ports, change.named)
  const before = at === null ? null : ports[at]!
  const port: AppPort =
    change.kind === "add"
      ? change.port
      : {
          containerPort: change.containerPort ?? before!.containerPort,
          hostPort: change.hostPort ?? before!.hostPort,
          protocol: change.protocol ?? before!.protocol,
        }
  if (
    before &&
    before.containerPort === port.containerPort &&
    before.hostPort === port.hostPort &&
    before.protocol === port.protocol
  ) {
    return { ports: [...ports], port: before, changed: false }
  }
  if (
    ports.some(
      (other, index) =>
        index !== at &&
        other.hostPort === port.hostPort &&
        other.protocol === port.protocol
    )
  ) {
    throw refused(
      `This App already publishes ${port.hostPort}/${port.protocol}.`
    )
  }
  if (at === null && ports.length >= MAXIMUM_APP_PORTS) {
    throw refused(`An App publishes at most ${MAXIMUM_APP_PORTS} ports.`)
  }
  return {
    ports:
      at === null
        ? [...ports, port]
        : ports.map((other, index) => (index === at ? port : other)),
    port,
    changed: true,
  }
}
