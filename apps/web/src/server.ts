import { applySavedSettings } from "./lib/saved-settings"

// The settings saved from Kiln's Settings page go over Hearth's environment
// before the rest of Hearth is loaded, since parts of it, sign-in for one,
// read a setting as they load. Hence the import that waits.
await applySavedSettings()
const hearth = await import("./hearth")

export const handleUpgrade = hearth.handleUpgrade
export const shutdownHearth = hearth.shutdownHearth
export default hearth.default
