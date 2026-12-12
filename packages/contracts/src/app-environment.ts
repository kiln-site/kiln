// An App's environment is kept as text, a variable to a line, as someone
// writes it. This is the one reading of it, Hearth's, the CLI's and the
// Relay's as it deploys: a line that isn't `NAME=value` sets nothing, a
// later line wins, and a value in matching quotes is what is inside them.

/** A variable's name, as an environment line can set one. */
export const APP_ENVIRONMENT_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u

const assignment = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/u

// Variables Docker and Compose read themselves: an App's environment can't
// steer its Relay's own Docker client with them, and the Relay skips them.
// `__proto__` has never reached a container either: the Relay used to keep
// an environment in an object that lost it, and one saved with it means
// what it always did.
const reserved =
  /^(?:PATH|HOME|__proto__|DOCKER_\w*|COMPOSE_\w*|BUILDKIT_\w*|BUILDX_\w*)$/u

/** Whether a Relay keeps a variable for itself, setting it for no App. */
export const appEnvironmentReserved = (name: string) => reserved.test(name)

function unquoted(value: string): string {
  const trimmed = value.trim()
  const quote = trimmed[0]
  return trimmed.length >= 2 &&
    (quote === '"' || quote === "'") &&
    trimmed.at(-1) === quote
    ? trimmed.slice(1, -1)
    : trimmed
}

const assigned = (line: string) => {
  const text = line.trim()
  return text.startsWith("#") ? null : (assignment.exec(text) ?? null)
}

/** One assignment with the same quoting rules as the container environment. */
export function appEnvironmentAssignment(line: string) {
  const match = assigned(line)
  if (match?.[1] === undefined) return
  return { name: match[1], value: unquoted(match[2] ?? "") }
}

/** A whole-value reference names an input explicitly granted to this App. */
export function appVariableReference(value: string | undefined) {
  return value?.match(/^\{\{\s*var\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}$/u)?.[1]
}

export function databaseReference(value: string) {
  const match = /^\{\{\s*database\.([a-z][a-z0-9-]*)\.([a-z]+)\s*\}\}$/u.exec(
    value
  )
  if (match?.[1] && match[2]) return { key: match[1], field: match[2] }
}

// Its line, quoted when reading it back bare would give another value.
const written = (name: string, value: string) =>
  `${name}=${unquoted(value) === value ? value : `"${value}"`}`

/**
 * Whether a value can be written on a line and read back as it is. A line
 * break of any kind would end it or leave the line unread, and a
 * container's environment holds no NUL.
 */
export function appEnvironmentHolds(value: string): boolean {
  if (value.includes("\0") || value.includes("\n")) return false
  const read = assigned(written("A", value))
  return read !== null && unquoted(read[2] ?? "") === value
}

/**
 * The variables an environment sets, each with the value a container gets,
 * in the order each was first set.
 */
export function appEnvironmentVariables(
  environment: string
): Map<string, string> {
  const variables = new Map<string, string>()
  for (const line of environment.split("\n")) {
    const entry = appEnvironmentAssignment(line)
    if (entry) variables.set(entry.name, entry.value)
  }
  return variables
}

/**
 * The number of the first line, from 1, that is neither blank, a comment,
 * nor `NAME=value`, which a Relay refuses to deploy; null when every line
 * is one of those.
 */
export function appEnvironmentUnreadLine(environment: string): number | null {
  const index = environment
    .split("\n")
    .findIndex(
      (line) =>
        line.trim() !== "" &&
        !line.trim().startsWith("#") &&
        assigned(line) === null
    )
  return index === -1 ? null : index + 1
}

/** An environment with variables changed, and what changed, by name. */
export interface AppEnvironmentChange {
  readonly environment: string
  /** Set to a value it didn't have. */
  readonly set: ReadonlyArray<string>
  /** Asked to be set to the value it already had: nothing was written. */
  readonly unchanged: ReadonlyArray<string>
  readonly removed: ReadonlyArray<string>
  /** Asked to be removed, and not set. */
  readonly notSet: ReadonlyArray<string>
}

/**
 * Sets and removes variables, touching only the lines of those that change.
 * A variable set to another value takes the place of the first line that
 * set it, as that line ended, and any later line that set it again goes;
 * one it didn't set yet is written after its last line that isn't blank. A
 * variable both set and removed is set. Every other line stays as it was
 * written, and an environment nothing changes in is the same text.
 */
export function changeAppEnvironment(
  environment: string,
  change: {
    readonly set: ReadonlyMap<string, string>
    readonly unset: Iterable<string>
  }
): AppEnvironmentChange {
  const current = appEnvironmentVariables(environment)
  const setting = new Map(
    [...change.set].filter(([name, value]) => current.get(name) !== value)
  )
  const unchanged = [...change.set.keys()].filter((name) => !setting.has(name))
  const unset = [...new Set(change.unset)].filter(
    (name) => !change.set.has(name)
  )
  const removing = new Set(unset.filter((name) => current.has(name)))
  const notSet = unset.filter((name) => !current.has(name))
  if (setting.size === 0 && removing.size === 0) {
    return { environment, set: [], unchanged, removed: [], notSet }
  }
  const placed = new Set<string>()
  const lines: Array<string> = []
  for (const line of environment.split("\n")) {
    const name = assigned(line)?.[1]
    const value = name === undefined ? undefined : setting.get(name)
    if (name === undefined || (value === undefined && !removing.has(name))) {
      lines.push(line)
    } else if (value !== undefined && !placed.has(name)) {
      placed.add(name)
      lines.push(written(name, value) + (line.endsWith("\r") ? "\r" : ""))
    }
  }
  const added = [...setting].filter(([name]) => !placed.has(name))
  if (added.length > 0) {
    let last = lines.length - 1
    while (last >= 0 && lines[last]?.trim() === "") last -= 1
    const ending = lines[last]?.endsWith("\r") ? "\r" : ""
    lines.splice(
      last + 1,
      0,
      ...added.map(([name, value]) => written(name, value) + ending)
    )
  }
  return {
    environment: lines.join("\n"),
    set: [...setting.keys()],
    unchanged,
    removed: [...removing],
    notSet,
  }
}

/**
 * An environment without the variables removed, and with those set, as
 * `changeAppEnvironment` changes it.
 */
export function appEnvironmentWith(
  environment: string,
  remove: Iterable<string>,
  set: ReadonlyMap<string, string> | Readonly<Record<string, string>>
): string {
  return changeAppEnvironment(environment, {
    set: set instanceof Map ? set : new Map(Object.entries(set)),
    unset: remove,
  }).environment
}
