import { parseYaml } from "@workspace/contracts/yaml"
import { Predicate, Result } from "effect"

// What a Compose file mounts into its services, read from the file as
// written, with where each is in it, so it can be opened there. Loaded on
// demand: the YAML parser stays out of the pages that don't show a Compose
// file's mounts.

export type ComposeMountKind = "bind" | "config" | "secret" | "volume"

export interface ComposeMount {
  kind: ComposeMountKind
  // Its place in the file's structure.
  key: string
  readOnly: boolean
  service: string
  // A volume's or config's name, or a bind's path as written. Empty for an
  // anonymous volume.
  source: string
  target: string
  // A volume's name in Docker, when the file decides it: the name it gives
  // the volume, or its key for an external one. Null for a volume the file
  // leaves to be made, which Kiln keeps on a Kiln volume when it deploys,
  // for an anonymous volume, and for anything but a volume.
  dockerName: string | null
  // Where a config or secret is read from, as the file says.
  origin: string | null
  // Where its definition ends in the text, for the editor's cursor, or null
  // for one the file doesn't write out as a block under its service, such
  // as one a YAML merge brings in.
  end: number | null
}

type Section = "configs" | "secrets" | "volumes"
const sections: ReadonlyArray<Section> = ["volumes", "configs", "secrets"]

// The file's mounts, or null when it isn't a Compose file this can read.
// `project` is the Compose project the Relay runs it as, which names its
// volumes.
export function composeMounts(
  text: string,
  project: string
): ReadonlyArray<ComposeMount> | null {
  const parsed = parseYaml(text)
  if (Result.isFailure(parsed)) return null
  const file = parsed.success
  if (!Predicate.isObject(file) || !Predicate.isObject(file.services)) {
    return null
  }
  const written = blockUnder(linesOf(text), "services")
  const mounts: Array<ComposeMount> = []
  for (const [service, definition] of Object.entries(file.services)) {
    if (!Predicate.isObject(definition)) continue
    for (const section of sections) {
      const entries = definition[section]
      if (!Array.isArray(entries)) continue
      const ends = entryEnds(written, service, section, entries.length)
      entries.forEach((entry: unknown, index) => {
        const mount =
          section === "volumes"
            ? volumeMount(file, project, entry)
            : fileMount(file, section, entry)
        if (mount) {
          mounts.push({
            ...mount,
            end: ends?.[index] ?? null,
            key: mountKey(service, section, index),
            service,
          })
        }
      })
    }
  }
  return mounts
}

// Where each entry of a service's section ends, found in the lines under
// `services:` as a block sequence under the service. Null when the section
// isn't written that way, or the entries found aren't the ones parsed.
function entryEnds(
  services: ReadonlyArray<Line> | null,
  service: string,
  section: Section,
  count: number
): ReadonlyArray<number> | null {
  const definition = services && blockUnder(services, service)
  const entries = definition && blockUnder(definition, section)
  if (!entries || entries.length === 0) return null
  const indent = entries[0]!.indent
  const starts = entries.flatMap((line, at) =>
    line.indent === indent && isItem(line) ? [at] : []
  )
  if (starts.length !== count) return null
  return starts.map(
    (_, index) => entries[(starts[index + 1] ?? entries.length) - 1]!.end
  )
}

// A line of the text with content: not blank, not only a comment.
interface Line {
  content: string
  // Where its content ends, without trailing white space.
  end: number
  indent: number
}

function linesOf(text: string): ReadonlyArray<Line> {
  const lines: Array<Line> = []
  // A byte order mark, which files from GitHub keep, is not indentation.
  let start = text.startsWith("\uFEFF") ? 1 : 0
  for (const raw of text.slice(start).split("\n")) {
    const trimmed = raw.trimEnd()
    // YAML indents with spaces only.
    const indent = /^ */u.exec(trimmed)![0].length
    const content = trimmed.slice(indent)
    if (content && !content.startsWith("#")) {
      lines.push({ content, end: start + trimmed.length, indent })
    }
    start += raw.length + 1
  }
  return lines
}

// The lines under a block's key, or null when the block has no such key.
// A sequence may sit at its key's indentation.
function blockUnder(
  block: ReadonlyArray<Line>,
  key: string
): ReadonlyArray<Line> | null {
  const indent = block[0]?.indent
  const at = block.findIndex(
    (line) => line.indent === indent && keyOf(line) === key
  )
  if (at === -1) return null
  const end = block.findIndex(
    (line, index) => index > at && line.indent === indent && !isItem(line)
  )
  return block.slice(at + 1, end === -1 ? undefined : end)
}

// A quoted key with escapes in it names no key here, since its text isn't
// what it spells.
function keyOf(line: Line): string | undefined {
  const key = /^(?:"([^"\\]*)"|'([^']*)'|([^\s"'#][^:#]*?))\s*:(?:\s|$)/u.exec(
    line.content
  )
  return key ? (key[1] ?? key[2] ?? key[3]) : undefined
}

function isItem(line: Line) {
  return line.content === "-" || line.content.startsWith("- ")
}

function volumeMount(
  file: Record<string, unknown>,
  project: string,
  entry: unknown
): Omit<ComposeMount, "end" | "key" | "service"> | null {
  if (typeof entry === "string") {
    const [first, second, mode] = splitShort(entry)
    // "/data" alone: an anonymous volume.
    const source = second === undefined ? "" : first
    const target = second ?? first
    const kind = source ? sourceKind(source) : "volume"
    return {
      dockerName: kind === "volume" ? volumeName(file, project, source) : null,
      kind,
      origin: null,
      readOnly: shortReadOnly(mode),
      source,
      target,
    }
  }
  if (!Predicate.isObject(entry) || typeof entry.target !== "string")
    return null
  const source = typeof entry.source === "string" ? entry.source : ""
  if (entry.type !== "bind" && entry.type !== "volume") return null
  return {
    dockerName:
      entry.type === "volume" ? volumeName(file, project, source) : null,
    kind: entry.type,
    origin: null,
    // Compose takes "true" for true too.
    readOnly: entry.read_only === true || entry.read_only === "true",
    source,
    target: entry.target,
  }
}

function fileMount(
  file: Record<string, unknown>,
  section: "configs" | "secrets",
  entry: unknown
): Omit<ComposeMount, "end" | "key" | "service"> | null {
  const name =
    typeof entry === "string"
      ? entry
      : Predicate.isObject(entry) && typeof entry.source === "string"
        ? entry.source
        : null
  if (name === null) return null
  const target =
    Predicate.isObject(entry) && typeof entry.target === "string"
      ? entry.target
      : defaultFileTarget(section, name)
  const declared = Predicate.isObject(file[section])
    ? file[section][name]
    : undefined
  return {
    dockerName: null,
    kind: section === "configs" ? "config" : "secret",
    origin: !Predicate.isObject(declared)
      ? null
      : typeof declared.file === "string"
        ? declared.file
        : typeof declared.environment === "string"
          ? `$${declared.environment}`
          : "content" in declared
            ? "Written in the file"
            : null,
    readOnly: true,
    source: name,
    target,
  }
}

function volumeName(
  file: Record<string, unknown>,
  project: string,
  source: string
): string | null {
  if (!source) return null
  const declared = Predicate.isObject(file.volumes)
    ? file.volumes[source]
    : undefined
  // Named as Compose would name it anyway, it is still left to be made.
  // That is under the project the Relay runs it as, whatever name the file
  // gives itself.
  if (
    Predicate.isObject(declared) &&
    typeof declared.name === "string" &&
    declared.name !== `${project}_${source}`
  ) {
    return declared.name
  }
  if (Predicate.isObject(declared) && declared.external) return source
  // One with a driver of its own is Compose's to make, under the project.
  const options = Predicate.isObject(declared)
    ? declared.driver_opts
    : undefined
  return Predicate.isObject(declared) &&
    ((declared.driver !== undefined && declared.driver !== "local") ||
      (Predicate.isObject(options) && Object.keys(options).length > 0))
    ? `${project}_${source}`
    : null
}

function defaultFileTarget(section: "configs" | "secrets", name: string) {
  return section === "configs" ? `/${name}` : `/run/secrets/${name}`
}

// Compose reads a source that starts like a path as a bind, and anything
// else as a volume's name. A variable is most often a path.
function sourceKind(source: string): "bind" | "volume" {
  return /^[./~$]/u.test(source) ? "bind" : "volume"
}

// Compose takes the last of ro and rw in a mode.
function shortReadOnly(mode: string | undefined): boolean {
  const access = (mode ?? "")
    .split(",")
    .filter((flag) => flag === "ro" || flag === "rw")
  return access.at(-1) === "ro"
}

// "source:target:mode", where a ${VAR:-default} may hold colons of its own.
function splitShort(entry: string): Array<string> {
  const parts: Array<string> = []
  let depth = 0
  let part = ""
  for (let at = 0; at < entry.length; at += 1) {
    const character = entry[at]
    if (character === "$" && entry[at + 1] === "{") depth += 1
    if (character === "}" && depth > 0) depth -= 1
    if (character === ":" && depth === 0) {
      parts.push(part)
      part = ""
      continue
    }
    part += character
  }
  parts.push(part)
  return parts
}

function mountKey(service: string, section: Section, index: number) {
  return JSON.stringify([service, section, index])
}
