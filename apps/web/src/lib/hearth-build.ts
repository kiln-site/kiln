import { Result } from "effect"

// The Hearth build that served this code, the same in its server and browser
// bundles. A page whose build differs from the Hearth it reaches is running a
// Hearth that has since been replaced, and its lazily loaded chunks are gone.
export const hearthBuild = `${import.meta.env.VITE_KILN_VERSION}+${import.meta.env.VITE_KILN_BUILD_SHA}`

// Hearth names its build first on every realtime stream, so an open page
// learns of an update as soon as its stream reconnects to the new Hearth.
export const hearthBuildEvent = "hearth"

export function encodeHearthBuild(encoder: TextEncoder): Uint8Array {
  return encoder.encode(
    `event: ${hearthBuildEvent}\ndata: ${JSON.stringify({ build: hearthBuild })}\n\n`
  )
}

export function isOtherHearthBuild(data: unknown): boolean {
  if (typeof data !== "string") return false
  const build: unknown = Result.getOrElse(
    Result.try(() => JSON.parse(data)?.build),
    () => null
  )
  return typeof build === "string" && build !== hearthBuild
}
