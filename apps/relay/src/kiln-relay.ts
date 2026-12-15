// The Relay image's one executable, `/usr/local/bin/kiln-relay`. With no
// role it's the Relay, and anything it doesn't know, as `platform`, `pair`
// and the settings commands, goes to the Relay's own command line. A role
// runs one module on its own, with no Relay: helpers of the Relay's image
// are started with theirs (`relayRoleCommand`), the updater with `updater`,
// the database browser's worker process with its own (`relayRoleProcess`),
// the installer runs `replace`, and people `backup-password`.
import { config as configureZod } from "zod"

import type { RelayRole } from "./relay-executable.js"

const roles: Record<
  RelayRole | "backup-password" | "replace",
  () => Promise<unknown>
> = {
  "backup-password": () => import("./backup-password.js"),
  "database-browser-worker": () => import("./database-browser-worker.js"),
  "host-files-helper": () => import("./host-files-helper.js"),
  replace: () => import("./replace-relay.js"),
  "security-inventory-helper": () => import("./security-inventory-helper.js"),
  "tar-restore-helper": () => import("./tar-restore-helper.js"),
  updater: () => import("./updater.js"),
}

// zod otherwise compiles each object schema's parser with `new Function`,
// which a compiled Relay can only interpret. A schema decides when it's
// made, so this goes before any module that makes one.
configureZod({ jitless: true })

// Script paths callers give the image's entrypoint. The last Relay release
// on Node starts the new release's updater by its path; remove that after
// one release. The installer runs replace-relay by its path, which every
// Relay image answers to. A replaced Relay starts with the image's own
// command.
const scriptRoles: Partial<Record<string, keyof typeof roles>> = {
  "dist/src/updater.mjs": "updater",
  "dist/src/replace-relay.mjs": "replace",
}
const name = scriptRoles[process.argv[2] ?? ""] ?? process.argv[2] ?? ""
const role = Object.hasOwn(roles, name)
  ? roles[name as keyof typeof roles]
  : undefined
if (role) {
  // Each role reads its arguments from argv[2] on, as it did run alone.
  process.argv.splice(2, 1)
  await role()
} else {
  await import("./index.js")
}
