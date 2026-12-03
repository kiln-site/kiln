import type { AppPort } from "@workspace/contracts"

/**
 * How one of an App's ports is named: `8080-tcp`. It has no name or ID of
 * its own, so it's named by its public port and protocol.
 */
export const appPortId = (port: Pick<AppPort, "hostPort" | "protocol">) =>
  `${port.hostPort}-${port.protocol}`

/** A port on a host, with an IPv6 host in its brackets. */
export function hostPort(host: string, port: number): string {
  return `${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}:${port}`
}

export const portProtocolLabels = {
  both: "TCP + UDP",
  tcp: "TCP",
  udp: "UDP",
} as const
