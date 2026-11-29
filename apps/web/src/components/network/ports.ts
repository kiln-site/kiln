/** A port on a host, with an IPv6 host in its brackets. */
export function hostPort(host: string, port: number): string {
  return `${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}:${port}`
}

export const portProtocolLabels = {
  both: "TCP + UDP",
  tcp: "TCP",
  udp: "UDP",
} as const
