import {
  instanceNouns,
  type CliInstanceInfo,
  type CliListKind,
} from "@workspace/contracts"

import { commandError } from "./errors.js"

// The kind nouns (`kiln servers list`, `kiln app info <id>`): each is a
// generic verb with its kind fixed, never a copy of it.

/** The kinds `kiln list` lists, each with its plural noun. */
export const listKinds = {
  server: "servers",
  app: "apps",
  database: "databases",
  tunnel: "tunnels",
} as const satisfies Record<CliListKind, string>

/** The kinds whose one instance has commands of its own, by its noun. */
export const instanceKinds = ["server", "app", "database"] as const
export type InstanceKind = (typeof instanceKinds)[number]

type InfoKind = CliInstanceInfo["kind"]

const nouns: Record<InfoKind, string> = {
  ...instanceNouns,
  gateway: "gateway",
}

/** "game servers", "Apps": several of a kind, in a sentence. */
export function nounPlural(kind: CliListKind): string {
  return `${instanceNouns[kind]}s`
}

/** "game server", "App": what one of a kind is called in a sentence. */
export function noun(kind: InfoKind): string {
  return nouns[kind]
}

/** "a game server", "an App". */
export function aNoun(kind: InfoKind): string {
  return `${/^[aeiou]/iu.test(noun(kind)) ? "an" : "a"} ${noun(kind)}`
}

/**
 * What only some kinds' nouns offer, by the kinds whose noun offers it: a
 * game server's own, and ports, which a game server and an App have.
 */
const offeredBy: Partial<Record<string, ReadonlyArray<InstanceKind>>> = {
  brick: ["server"],
  console: ["server"],
  startup: ["server"],
  ports: ["server", "app"],
  flags: ["database"],
}

/**
 * Refuses an instance of another kind than the command's noun names,
 * saying what it is and what to run instead. `verb` is the command after
 * the noun, as `ports list`.
 */
export function wrongKind(
  info: { readonly id: string; readonly kind: InfoKind },
  expected: InstanceKind,
  verb: string
) {
  const offering = offeredBy[verb.split(" ")[0] ?? verb] ?? instanceKinds
  const own = offering.find((kind) => kind === info.kind)
  return commandError({
    code: "not_found",
    message: `${info.id} is ${aNoun(info.kind)}, not ${aNoun(expected)}.`,
    detail:
      offering.length === 1 && offering[0] !== undefined
        ? `Only ${aNoun(offering[0])} has \`${verb}\`.`
        : own
          ? `Run \`kiln ${own} ${verb} ${info.id}\` or \`kiln ${verb} ${info.id}\`.`
          : `Run \`kiln ${verb} ${info.id}\`.`,
  })
}
