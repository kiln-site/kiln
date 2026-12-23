import { lookup } from "node:dns"
import { connect, isIP, type LookupFunction } from "node:net"

import { isPublicRemoteAddress } from "./source-policy.js"

const CONNECT_TIMEOUT_MS = 4_000
const WEB_PORTS = [80, 443] as const

/** The code `publicLookup` fails with when a name leads only inside. */
export const NO_PUBLIC_ADDRESS = "ERR_NO_PUBLIC_ADDRESS"

/** Finds only a name's public addresses: what's checked is connected to. */
export const publicLookup: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { ...options, all: true }, (cause, addresses) => {
    const open = (addresses ?? []).filter(({ address }) =>
      isPublicRemoteAddress(address)
    )
    if (cause || open.length === 0) {
      callback(
        cause ??
          Object.assign(new Error("No public address"), {
            code: NO_PUBLIC_ADDRESS,
          }),
        ""
      )
    } else if (options.all) {
      callback(null, open)
    } else {
      callback(null, open[0]!.address, open[0]!.family)
    }
  })
}

/** Whether something answers at each of a public host's website ports. */
export async function webReachable(host: string): Promise<boolean> {
  if (isIP(host) !== 0 && !isPublicRemoteAddress(host)) return false
  const reached = await Promise.all(WEB_PORTS.map((port) => opens(host, port)))
  return reached.every(Boolean)
}

function opens(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, lookup: publicLookup, port })
    const done = (reached: boolean) => {
      socket.destroy()
      resolve(reached)
    }
    socket.setTimeout(CONNECT_TIMEOUT_MS, () => done(false))
    socket.once("connect", () => done(true))
    socket.once("error", () => done(false))
  })
}
