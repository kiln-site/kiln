import { getDomain } from "tldts"

/** The domain someone registered that a host is under; none for an IP address or `localhost`. */
export function registeredDomain(hostname: string): string | null {
  return getDomain(hostname, { allowPrivateDomains: true })
}

export function rootDomainForHostname(hostname: string): string {
  const normalized = hostname
    .trim()
    .replace(/^[.]+|[.]+$/gu, "")
    .toLowerCase()
  if (!normalized) return ""
  return registeredDomain(normalized) ?? normalized
}
