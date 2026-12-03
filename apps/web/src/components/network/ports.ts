import type { AppPort } from "@workspace/contracts"

/**
 * How one of an App's ports is named: `8080-tcp`. It has no name or ID of
 * its own, so it's named by its public port and protocol.
 */
export const appPortId = (port: Pick<AppPort, "hostPort" | "protocol">) =>
  `${port.hostPort}-${port.protocol}`

/**
 * With its internal port too, `8080-tcp-80`: what names one of several
 * saved at one public port and protocol, which an older save could leave
 * and which can't deploy.
 */
export const appPortFullId = (port: AppPort) =>
  `${appPortId(port)}-${port.containerPort}`

/**
 * Each of an App's saved ports' names, in their order: `appPortId`'s, or
 * its full one where another is saved at the same public port and protocol.
 */
export function appPortNames(ports: ReadonlyArray<AppPort>): Array<string> {
  const saved = new Map<string, number>()
  for (const port of ports) {
    saved.set(appPortId(port), (saved.get(appPortId(port)) ?? 0) + 1)
  }
  return ports.map((port) =>
    (saved.get(appPortId(port)) ?? 0) > 1
      ? appPortFullId(port)
      : appPortId(port)
  )
}

/** A port on a host, with an IPv6 host in its brackets. */
export function hostPort(host: string, port: number): string {
  return `${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}:${port}`
}

export const portProtocolLabels = {
  both: "TCP + UDP",
  tcp: "TCP",
  udp: "UDP",
} as const
