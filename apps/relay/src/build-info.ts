import release from "../../../release.json" with { type: "json" }

const bakedCommit = String(import.meta.env?.KILN_BUILD_SHA ?? "").trim()
const bakedVersion = String(import.meta.env?.KILN_VERSION ?? "").trim()

/** Full commit SHA baked at pack time, or empty when unavailable. */
export const relayBuildCommit = bakedCommit

/** Release version baked at pack time, or `development` when unavailable. */
export const relayBuildVersion = bakedVersion || "development"

// The source Relay runs under tsx without Vite's baked constants. Use the
// same build override and release line as Hearth for recipe compatibility.
export const relayBrickVersion =
  bakedVersion || process.env.KILN_VERSION?.trim() || release.releaseLine

/** Packed for a release, such as a published image; false from source. */
export const relayReleaseBuild = import.meta.env?.KILN_RELEASE_BUILD === true

/** Short SHA for display, or `development` when no commit was baked. */
export function relayBuildLabel(): string {
  return relayBuildVersion === "development"
    ? relayBuildCommit
      ? relayBuildCommit.slice(0, 7)
      : "development"
    : relayBuildVersion
}
