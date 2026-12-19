import { Schema } from "effect"
import { z } from "zod"

/**
 * The kinds of instance (docs/instances.md), defined once. Everything that
 * names a kind takes its type from here, in one of two spellings:
 *
 * - **A kind** (`InstanceKind`) is what Kiln calls it: in Hearth's own
 *   code and pages, the CLI and the instance directory. A game server is
 *   `server`.
 * - **A scope type** (`ScopeType`) is the same kind where a record or a
 *   wire names what something belongs to: permission scopes, lane keys,
 *   the Relay protocol, and stored rows such as grants, addresses, backups
 *   and schedules. A game server is `instance` there, and those formats
 *   outlive a release, so the spelling stays.
 *
 * `scopeType` and `instanceKind` convert between the two, and nothing else
 * does: code that needs the other spelling calls one of them rather than
 * comparing strings.
 */
export const instanceKinds = [
  "relay",
  "server",
  "app",
  "database",
  "tunnel",
] as const
export type InstanceKind = (typeof instanceKinds)[number]
export const InstanceKind = Schema.Literals(instanceKinds)
export const instanceKindSchema = z.enum(instanceKinds)

/** What a Relay hosts: every kind but the Relay itself, each from a Brick. */
export const hostedKinds = ["server", "app", "database", "tunnel"] as const
export type HostedKind = (typeof hostedKinds)[number]
export const HostedKind = Schema.Literals(hostedKinds)
export const hostedKindSchema = z.enum(hostedKinds)

/**
 * A resource: a game server, an App or a database, which lives whole on
 * one Relay. A tunnel reaches several through its gateways, so what holds
 * for one Relay's worth of something (limits, moving, backups, groups)
 * holds for these.
 */
export const resourceKinds = ["server", "app", "database"] as const
export type ResourceKind = (typeof resourceKinds)[number]
export const ResourceKind = Schema.Literals(resourceKinds)
export const resourceKindSchema = z.enum(resourceKinds)

/** Every kind, as scopes and stored records spell it. */
export const scopeTypes = [
  "relay",
  "instance",
  "app",
  "database",
  "tunnel",
] as const
export type ScopeType = (typeof scopeTypes)[number]
export const ScopeType = Schema.Literals(scopeTypes)
export const scopeTypeSchema = z.enum(scopeTypes)

/** What a Relay hosts, as scopes and stored records spell it. */
export const hostedScopeTypes = [
  "instance",
  "app",
  "database",
  "tunnel",
] as const
export type HostedScopeType = (typeof hostedScopeTypes)[number]
export const HostedScopeType = Schema.Literals(hostedScopeTypes)
export const hostedScopeTypeSchema = z.enum(hostedScopeTypes)

/** A resource, as scopes and stored records spell it. */
export const resourceTypes = ["instance", "app", "database"] as const
export type ResourceType = (typeof resourceTypes)[number]
export const ResourceType = Schema.Literals(resourceTypes)
export const resourceTypeSchema = z.enum(resourceTypes)

/** The scope type of a kind: `instance` for a game server, else its kind. */
export type ScopeTypeOf<Kind extends InstanceKind> = Kind extends "server"
  ? "instance"
  : Kind

/** The kind a scope type names: `server` for `instance`, else itself. */
export type InstanceKindOf<Type extends ScopeType> = Type extends "instance"
  ? "server"
  : Type

/** A kind as scopes and stored records spell it. */
export function scopeType<Kind extends InstanceKind>(
  kind: Kind
): ScopeTypeOf<Kind> {
  return (kind === "server" ? "instance" : kind) as ScopeTypeOf<Kind>
}

/** The kind a scope or a stored record names. */
export function instanceKind<Type extends ScopeType>(
  type: Type
): InstanceKindOf<Type> {
  return (type === "instance" ? "server" : type) as InstanceKindOf<Type>
}

/**
 * What each kind is called in a sentence: "this game server", "this App".
 * A game server is never just a "server" beside the other kinds, and a
 * Relay never one at all.
 */
export const instanceNouns = {
  app: "App",
  database: "database",
  relay: "Relay",
  server: "game server",
  tunnel: "tunnel",
} as const satisfies Record<InstanceKind, string>

/** A noun as a label starts with it: "Game server", "App". */
export function nounLabel(noun: string): string {
  return `${noun.charAt(0).toUpperCase()}${noun.slice(1)}`
}

/**
 * A noun as a sentence starts with it, after the article its sound takes:
 * "A game server", "An App".
 */
export function aNoun(noun: string): string {
  return `${/^[aeiou]/i.test(noun) ? "An" : "A"} ${noun}`
}

/**
 * A Brick's `kind` for each kind of instance one makes (`kiln.brick/v2`),
 * which calls a game server `game-server`.
 */
export const brickKindOf = {
  app: "app",
  database: "database",
  server: "game-server",
  tunnel: "tunnel",
} as const satisfies Record<HostedKind, string>

/** The kind of instance a Brick of this `kind` makes. */
export function brickInstanceKind<
  Kind extends (typeof brickKindOf)[HostedKind],
>(kind: Kind): Kind extends "game-server" ? "server" : Kind {
  return (
    kind === "game-server" ? "server" : kind
  ) as Kind extends "game-server" ? "server" : Kind
}

/**
 * Where an instance's pages are in Hearth, under its own URL: `/app/<id>`,
 * `/db/<id>`, `/server/<id>`, `/relay/<id>`, `/tunnel/<id>`. Each opens the
 * first of its pages the person may see. A gateway's are its tunnel's.
 */
export function instancePagePath(kind: InstanceKind, id: string): string {
  return `/${instancePageSegments[kind]}/${encodeURIComponent(id)}`
}

export const instancePageSegments = {
  app: "app",
  database: "db",
  relay: "relay",
  server: "server",
  tunnel: "tunnel",
} as const satisfies Record<InstanceKind, string>
