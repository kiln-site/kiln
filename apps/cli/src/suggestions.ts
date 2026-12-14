import { Option } from "effect"
import { type Command, CommandSpec } from "effect/cli"

// kinds.ts imports errors.ts, which imports this module; read its exports
// only inside functions.
import { instanceKinds, listKinds } from "./kinds.js"

// The command an unknown one was most likely meant to be. Plural groups list
// and create (`kiln relays list`), singular ones act on one (`kiln relay info
// <relay-id>`), so a verb typed under the wrong one is found under the other,
// read from the command tree itself. Only a word the CLI knows is ever said
// back: a secret pasted where a command goes must not reach stderr.

// Words people use for showing one thing; each is `info` where there is
// one, or else `list`.
const showWords = new Set([
  "info",
  "get",
  "show",
  "inspect",
  "describe",
  "status",
])

// Commands people guess for one instance, and the command each is, after
// `kiln` or a kind noun (`kiln server`).
const instanceGuesses: Record<string, string> = {
  start: "power <id> start",
  stop: "power <id> stop",
  restart: "power <id> restart",
  reboot: "power <id> restart",
  kill: "power <id> kill",
  rm: "delete <id>",
  remove: "delete <id>",
  destroy: "delete <id>",
  get: "info <id>",
  info: "info <id>",
  status: "info <id>",
  show: "info <id>",
  inspect: "info <id>",
  describe: "info <id>",
  redeploy: "deploy <id>",
  rebuild: "deploy <id>",
  mv: "rename <id> <name>",
  resize: "limits <id>",
  tail: "logs <id> --follow",
  exec: "console <id> <command>",
  run: "console <id> <command>",
  send: "console <id> <command>",
  rcon: "console <id> <command>",
}

// Commands people guess after `kiln` alone.
const topLevelGuesses: Record<string, string> = {
  auth: "whoami",
  profiles: "profile list",
  details: "about",
  skills: "skill show",
  ls: "list",
  ps: "list",
  upload: "files upload <id> <source>",
  download: "files download <id> <path>",
  read: "files read <id> <path>",
  cat: "files read <id> <path>",
  write: "files write <id> <path>",
  create: "servers create <relay-id> <brick> --name <name>",
  new: "servers create <relay-id> <brick> --name <name>",
}

/** An unknown command and the one it most likely meant, both whole. */
export interface Suggestion {
  readonly typed: string
  readonly command: string
}

/**
 * Where a mistyped command lives: `kiln relays get` is `kiln relay info
 * <relay-id>`, `kiln relay list` is `kiln relays list` and `kiln restart` is
 * `kiln power <id> restart`. `parent` is the command path the word was typed
 * under, root first.
 */
export function suggestCommand(
  root: Command.Command.Any,
  parent: ReadonlyArray<string>,
  typed: string
): Suggestion | null {
  const word = typed.toLowerCase()
  const [, group, ...deeper] = parent
  if (deeper.length > 0) return null
  const found = (command: string): Suggestion => ({
    typed: [...parent, word].join(" "),
    command,
  })
  if (group === undefined) {
    const guess = own(topLevelGuesses, word) ?? own(instanceGuesses, word)
    return guess === undefined ? null : found(`kiln ${guess}`)
  }
  const rootName = parent[0] ?? root.name
  const here = subcommandsOf(root, [rootName, group])
  const other = counterpart(root, rootName, group)
  const elsewhere = other ? subcommandsOf(root, [rootName, other]) : []
  // A verb the other form of this group has.
  if (other && elsewhere.includes(word)) {
    return found(usage(root, [rootName, other, word]))
  }
  if (showWords.has(word)) {
    if (here.includes("info")) {
      return found(usage(root, [rootName, group, "info"]))
    }
    if (other && elsewhere.includes("info")) {
      return found(usage(root, [rootName, other, "info"]))
    }
    // A group of things with no one to show, as `kiln domains`, lists them.
    if (here.includes("list")) {
      return found(usage(root, [rootName, group, "list"]))
    }
  }
  const ofInstances = [...instanceKinds, ...Object.values(listKinds)].some(
    (kind) => kind === group
  )
  const guess = ofInstances ? own(instanceGuesses, word) : undefined
  return guess === undefined ? null : found(`kiln ${guess}`)
}

const own = (guesses: Record<string, string>, word: string) =>
  Object.hasOwn(guesses, word) ? guesses[word] : undefined

// The singular of a plural group, or the plural of a singular one, when the
// CLI has both (`relays` and `relay`).
function counterpart(
  root: Command.Command.Any,
  rootName: string,
  group: string
): string | null {
  const groups = subcommandsOf(root, [rootName])
  const other = group.endsWith("s") ? group.slice(0, -1) : `${group}s`
  return groups.includes(other) ? other : null
}

function subcommandsOf(
  root: Command.Command.Any,
  path: ReadonlyArray<string>
): ReadonlyArray<string> {
  return Option.match(CommandSpec.resolve(root, path), {
    onNone: () => [],
    onSome: (spec) =>
      spec.subcommands
        .filter((subcommand) => !subcommand.unlisted)
        .map((subcommand) => subcommand.name),
  })
}

// A command and the arguments it takes, as its help's usage spells them.
function usage(root: Command.Command.Any, path: ReadonlyArray<string>): string {
  const args = Option.match(CommandSpec.resolve(root, path), {
    onNone: () => [],
    onSome: (spec) =>
      spec.arguments.map((argument) => {
        const name = `<${argument.name}${argument.variadic ? "..." : ""}>`
        return argument.required ? name : `[${name}]`
      }),
  })
  return [...path, ...args].join(" ")
}
