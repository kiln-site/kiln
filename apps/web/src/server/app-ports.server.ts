import { MAXIMUM_APP_PORTS, type AppPort } from "@workspace/contracts"

import { InvalidRequestError, ResourceNotFoundError } from "@/effect/errors"

// One port an App publishes, added, changed or removed in the list its
// configuration saves, by the rules its Network page's Port form keeps. An
// App's port has no name or ID of its own, so it's named by its public port
// and protocol.

/** How one of an App's ports is named: `8080-tcp`. */
export const appPortId = (port: Pick<AppPort, "hostPort" | "protocol">) =>
  `${port.hostPort}-${port.protocol}`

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

// By its public port and protocol, or by its public port alone where only
// one protocol publishes it.
function namedAppPort(ports: ReadonlyArray<AppPort>, named: string): number {
  const exact = ports.flatMap((port, at) =>
    appPortId(port) === named ? [at] : []
  )
  const byHostPort = ports.flatMap((port, at) =>
    String(port.hostPort) === named ? [at] : []
  )
  const found = exact.length > 0 ? exact : byHostPort
  if (found.length > 1) {
    throw refused(
      exact.length > 0
        ? `${named} is published more than once. Save its ports from its Network page.`
        : `Port ${named} is published more than once. Name one: ${found
            .map((at) => appPortId(ports[at]!))
            .join(", ")}`
    )
  }
  const [at] = found
  if (at !== undefined) return at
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
    const at = namedAppPort(ports, change.named)
    return {
      ports: ports.filter((_port, index) => index !== at),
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
