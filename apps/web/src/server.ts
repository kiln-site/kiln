// Load metadata before the dynamic Hearth import. In production the X.509
// dependency can run before the certificate module that imports it.
import "reflect-metadata"
import { loadKilnSettings } from "./effect/kiln-settings"
import { migrateDatabase } from "./effect/migrations"
import { checkHearthSettings } from "./lib/settings"

// Before anything uses them, so a setting Hearth can't use stops it here,
// naming the variable.
checkHearthSettings()
await migrateDatabase()
// Kiln's settings are in the database, and parts of Hearth, sign-in for one,
// read a setting as they load. So the rest of Hearth is loaded only once the
// settings are: an import that waits, since the imports at the top of a
// module all load before any of it runs.
await loadKilnSettings()
const hearth = await import("./hearth")

export const handleUpgrade = hearth.handleUpgrade
export const prepareShutdown = hearth.prepareShutdown
export const shutdownHearth = hearth.shutdownHearth
export default hearth.default
