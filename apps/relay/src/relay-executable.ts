import { dirname, extname, join } from "node:path"

/**
 * The Relay image's one executable (`./kiln-relay.ts`), which is the Relay
 * itself or, given a role, one of the jobs its containers run.
 */
export const RELAY_EXECUTABLE = "/usr/local/bin/kiln-relay"

/** What a container of the Relay's own image is started to do. */
export type RelayRole =
  | "host-files-helper"
  | "security-inventory-helper"
  | "tar-restore-helper"
  | "updater"

/**
 * Whether the Relay runs from its source, whose helpers are of a stock image
 * and find its code and tools in what development mounts into it.
 */
export function helpersInDevelopment(): boolean {
  return extname(process.argv[1] ?? "") === ".ts"
}

/**
 * How a helper of the Relay's own image runs `role`. In development that's
 * a stock Node image with the Relay's source mounted, so Node runs the same
 * entry through tsx.
 */
export function relayRoleCommand(
  role: RelayRole,
  args: ReadonlyArray<string> = []
): { readonly Cmd: Array<string>; readonly Entrypoint: Array<string> } {
  if (!helpersInDevelopment()) {
    return { Cmd: [role, ...args], Entrypoint: [RELAY_EXECUTABLE] }
  }
  const entry = join(dirname(process.argv[1] ?? ""), "kiln-relay.ts")
  return {
    Cmd: ["--import", "tsx", entry, role, ...args],
    Entrypoint: [process.execPath],
  }
}
