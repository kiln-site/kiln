import { Resolver } from "node:dns/promises"
import { Effect } from "effect"

/**
 * The public IP address Hearth's machine reaches the internet from, found
 * once as Hearth starts (docs/kiln-settings.md#hearths-address). Without a
 * saved address Hearth is reached there, and it always accepts sign-in
 * there, so a wrong address can't lock everyone out.
 */

// Kept on globalThis because Vite reloads this module in development
// without restarting Hearth.
const state = globalThis as typeof globalThis & {
  kilnPublicIp?: string | null
}

/** Hearth's public IP address, once found, or null where none was. */
export function hearthPublicIp(): string | null {
  return state.kilnPublicIp ?? null
}

// As a Relay finds its own: OpenDNS answers with the address that asked.
const discover = Effect.tryPromise({
  try: async () => {
    const resolver = new Resolver({ timeout: 2_000, tries: 1 })
    resolver.setServers(["208.67.222.222", "208.67.220.220"])
    const [address] = await resolver.resolve4("myip.opendns.com")
    if (!address) throw new Error("Public DNS returned no address")
    return address
  },
  catch: (cause) => cause,
}).pipe(
  Effect.timeout("3 seconds"),
  Effect.catchCause(() => Effect.succeed(null)),
  Effect.withSpan("Hearth.publicIp.discover")
)

// Tests have no network to ask; Hearth's server asks once.
if (!process.env.VITEST && state.kilnPublicIp === undefined) {
  state.kilnPublicIp = await Effect.runPromise(discover)
}
