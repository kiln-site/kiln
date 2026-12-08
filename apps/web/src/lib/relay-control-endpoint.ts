import { Option } from "effect"

import { relayControlDialPath } from "@workspace/contracts"

import { kilnPublicUrl } from "@/lib/environment"
import {
  hearthSettings,
  readHearthSetting,
  savedSettings,
} from "@/lib/settings"

// Which side opens a Relay's control connection: Hearth dialing the Relay,
// or the Relay dialing Hearth.
export type RelayControlDirection = "hearth" | "relay"

export interface RelayEndpoint {
  // Which side this Hearth keeps when both can connect; left as the
  // connection has it when not given.
  controlDial?: RelayControlDirection
  hostname: string
  id: string
  managedTls?: boolean
  port: number
  useTls: boolean
}

/**
 * Where Relays should open their control connections to this Hearth:
 * KILN_RELAY_DIAL_URL when Relays reach it at another address than people
 * do, such as the platform Relay beside it, else Kiln's address. Null
 * when that's this machine's own loopback, which no Relay can dial.
 *
 * Kiln's address is the one saved, which Relays are sent as a setting too,
 * even while Hearth still runs at the last: Kiln is there once Hearth
 * restarts, and a Relay told the old one would go on dialing it.
 */
export function hearthDialUrl(): string | null {
  const configured = Option.getOrUndefined(
    readHearthSetting(hearthSettings.relayDialUrl)
  )
  const saved = savedSettings()?.rows.get("KILN_URL")
  const base = configured
    ? new URL(configured)
    : saved
      ? new URL(saved)
      : kilnPublicUrl()
  if (!configured && isLoopbackHost(base.hostname)) return null
  return new URL(relayControlDialPath, base.origin).href
}

function isLoopbackHost(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "[::1]" ||
    /^127(?:\.\d{1,3}){3}$/u.test(hostname)
  )
}

export function relayControlEndpoint(relay: RelayEndpoint): RelayEndpoint {
  const initializedHostname = managedRelayHost()
  if (!initializedHostname || relay.hostname !== initializedHostname) {
    return relay
  }

  const configured = readHearthSetting(hearthSettings.relayControlUrl)
  if (Option.isSome(configured)) {
    const url = new URL(configured.value)
    return {
      ...relay,
      hostname: url.hostname,
      port: effectiveWebSocketPort(url),
      useTls: url.protocol === "wss:",
    }
  }
  if (!relay.managedTls) return relay

  return {
    ...relay,
    hostname: initializedHostname,
    port: managedRelayPort(),
    useTls: true,
  }
}

interface RelayPairingOriginOptions {
  browserOrigin: URL
  caCertificatePem: string | null
  enrollmentOrigin?: URL
}

export function relayPairingOrigin({
  browserOrigin,
  caCertificatePem,
  enrollmentOrigin,
}: RelayPairingOriginOptions): URL {
  if (enrollmentOrigin) return enrollmentOrigin
  if (!caCertificatePem) return browserOrigin

  const hostname = managedRelayHost()
  if (!hostname) return browserOrigin
  const port = managedRelayPort()

  const directOrigin = new URL(`https://${formatHost(hostname)}:${port}`)
  return directOrigin.hostname === browserOrigin.hostname
    ? directOrigin
    : browserOrigin
}

// KILN_RELAY_HOST/PORT name the environment-managed Relay's direct TLS
// listener; only a Relay advertising that exact host is redirected to it.
function managedRelayHost(): string | undefined {
  return Option.getOrUndefined(readHearthSetting(hearthSettings.relayHost))
}

function managedRelayPort(): number {
  return readHearthSetting(hearthSettings.relayPort)
}

function effectiveWebSocketPort(url: URL): number {
  if (url.port) return Number(url.port)
  return url.protocol === "wss:" ? 443 : 80
}

function formatHost(hostname: string): string {
  return hostname.includes(":") && !hostname.startsWith("[")
    ? `[${hostname}]`
    : hostname
}
