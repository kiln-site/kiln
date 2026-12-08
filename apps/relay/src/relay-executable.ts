import { dirname, extname, join } from "node:path"

/**
 * The Relay image's one executable (`./kiln-relay.ts`), which is the Relay
 * itself or, given a role, one of the jobs its containers run.
 */
export const RELAY_EXECUTABLE = "/usr/local/bin/kiln-relay"

/** What a helper process or container of the Relay is started to do. */
export type RelayRole =
  | "database-browser-worker"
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

/**
 * How the running Relay starts `role` as a child process of its own. Node
 * runs the Relay's entry again; a compiled Relay is the executable itself,
 * whose embedded entry Bun names under `/$bunfs/`.
 */
export function relayRoleProcess(role: RelayRole): {
  readonly args: Array<string>
  readonly command: string
} {
  const entry = process.argv[1] ?? ""
  return {
    args: entry.startsWith("/$bunfs/")
      ? [role]
      : ["--disable-warning=ExperimentalWarning", entry, role],
    command: process.execPath,
  }
}
