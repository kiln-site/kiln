// A label of a DNS name: letters, digits and inner hyphens. IPv4 addresses
// pass as names too.
const dnsName =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/u
const ipv6 = /^\[[0-9a-f:.]+\]$/u

/**
 * The http(s) origin of `value`, or null unless its host is a DNS name or
 * an IP address, with an optional port. The URL parser lets a host hold
 * quotes, `$` and backticks; an origin from here holds none, so it can go
 * into shell text, like the install script and the command that runs it.
 */
export function safeOrigin(value: string | undefined): string | null {
  const trimmed = value?.trim() ?? ""
  if (!URL.canParse(trimmed)) return null
  const url = new URL(trimmed)
  if (url.protocol !== "https:" && url.protocol !== "http:") return null
  if (!dnsName.test(url.hostname) && !ipv6.test(url.hostname)) return null
  if (!/^\d*$/u.test(url.port)) return null
  return `${url.protocol}//${url.host}`
}
