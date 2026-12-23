import { Option, Result, Schema } from "effect"
import type { ReactNode } from "react"

import type { IdentityStatusPresentation } from "@/components/identity-name"
import type { InstanceNameInstance } from "@/components/instance-name-presentation"

export type InstancePickerKind = InstanceNameInstance["kind"]

/** A saved or newly entered storage endpoint. */
export interface EndpointPickerIdentity {
  id: string
  kind: "endpoint"
}

/** A volume on a Relay. */
export interface VolumePickerIdentity {
  id: string
  kind: "volume"
  relayId: string
}

/** A group of instances, listed for what it keeps together. */
export interface GroupPickerIdentity {
  id: string
  kind: "group"
}

export type InstancePickerIdentity =
  | InstanceNameInstance
  | VolumePickerIdentity
  | GroupPickerIdentity

export type PickerIdentity =
  | InstancePickerIdentity
  | EndpointPickerIdentity
  | { kind: "action"; id: string }
  | { kind: "variable"; id: string }
  | { kind: "account"; id: string }
  | { kind: "tag"; id: string }
  /** Someone an alert channel mentions. */
  | { kind: "mention"; id: string }

export function isInstanceIdentity(identity: PickerIdentity) {
  return (
    identity.kind !== "volume" &&
    identity.kind !== "group" &&
    identity.kind !== "tag" &&
    identity.kind !== "mention" &&
    identity.kind !== "action" &&
    identity.kind !== "account" &&
    identity.kind !== "variable" &&
    identity.kind !== "endpoint"
  )
}

export interface InstancePickerItem<
  Identity extends PickerIdentity = InstanceNameInstance,
> {
  /** Drawn in place of an instance's card, for what isn't an instance. */
  card?: ReactNode
  /**
   * More than the row's two lines hold, in a card beside it while it's
   * hovered or reached with the arrow keys.
   */
  details?: ReactNode
  disabled?: boolean
  /** Set by the picker from the user's favorites. */
  favorite?: boolean
  identity: Identity
  key: string
  meta: string
  name: string
  /** Extra text matched by search, such as IDs or versions. */
  searchText?: string
  /**
   * Other rows this one stands for, by key, in a list where several are
   * chosen: it is ticked when all of them are, part-ticked when some are,
   * and choosing it is choosing them.
   */
  stands?: ReadonlyArray<string>
  /** A status in place of the instance's live state, such as Kiln's. */
  status?: IdentityStatusPresentation
}

export type AnyInstancePickerItem = InstancePickerItem<InstancePickerIdentity>
export type AnyPickerItem = InstancePickerItem<PickerIdentity>

export type InstancePickerFilterGroup = "favorite" | "type"

export interface InstancePickerFilter {
  group: InstancePickerFilterGroup
  id: string
  label: string
  matches: (item: AnyPickerItem) => boolean
}

export const favoriteInstancePickerFilter: InstancePickerFilter = {
  group: "favorite",
  id: "favorite",
  label: "Favorites",
  matches: (item) => item.favorite === true,
}

/**
 * Every filter the picker can offer. New flags are added here; type filters
 * only appear when a picker mixes instance types.
 */
export const instancePickerFilters: ReadonlyArray<InstancePickerFilter> = [
  {
    group: "type",
    id: "server",
    label: "Game Servers",
    matches: (item) => item.identity.kind === "server",
  },
  {
    group: "type",
    id: "database",
    label: "Databases",
    matches: (item) => item.identity.kind === "database",
  },
  {
    group: "type",
    id: "app",
    label: "Apps",
    matches: (item) => item.identity.kind === "app",
  },
  {
    group: "type",
    id: "tunnel",
    label: "Tunnels",
    matches: (item) => item.identity.kind === "tunnel",
  },
  {
    group: "type",
    id: "group",
    label: "Groups",
    matches: (item) => item.identity.kind === "group",
  },
  {
    group: "type",
    id: "volume",
    label: "Volumes",
    matches: (item) => item.identity.kind === "volume",
  },
  {
    group: "type",
    id: "relay",
    label: "Relays",
    matches: (item) => item.identity.kind === "relay",
  },
  {
    group: "type",
    id: "variable",
    label: "Variables",
    matches: (item) => item.identity.kind === "variable",
  },
  {
    group: "type",
    id: "account",
    label: "Accounts",
    matches: (item) => item.identity.kind === "account",
  },
  {
    group: "type",
    id: "tag",
    label: "Tags",
    matches: (item) => item.identity.kind === "tag",
  },
  favoriteInstancePickerFilter,
]

// No type filter shows every instance type.
export const defaultInstancePickerFilterIds: ReadonlyArray<string> = []

/** Filters worth offering for this set of items. */
export function availableInstancePickerFilters(
  items: ReadonlyArray<AnyPickerItem>
): ReadonlyArray<InstancePickerFilter> {
  const kinds = new Set(items.map((item) => item.identity.kind))
  return instancePickerFilters.filter(
    (filter) =>
      filter.group !== "type" || (kinds.size > 1 && items.some(filter.matches))
  )
}

/**
 * Filters combine with OR inside a group and AND across groups, so
 * "Game Servers + Databases + Favorites" means favorite game servers or databases.
 */
export function filterInstancePickerItems<T extends AnyPickerItem>(
  items: ReadonlyArray<T>,
  activeFilters: ReadonlyArray<InstancePickerFilter>
): ReadonlyArray<T> {
  if (activeFilters.length === 0) return items
  const groups = new Map<
    InstancePickerFilterGroup,
    Array<InstancePickerFilter>
  >()
  for (const filter of activeFilters) {
    const group = groups.get(filter.group)
    if (group) group.push(filter)
    else groups.set(filter.group, [filter])
  }
  return items.filter((item) =>
    Array.from(groups.values()).every((filters) =>
      filters.some((filter) => filter.matches(item))
    )
  )
}

const storageKeyPrefix = "kiln:instance-picker-filters:v1:"
const filtersChangedEvent = "kiln:instance-picker-filters:changed"
const decodeStoredFilterIds = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String))
)
const defaultFilterIdsSnapshot = JSON.stringify(defaultInstancePickerFilterIds)

export function instancePickerFilterIdsSnapshot(userId: string): string {
  if (typeof window === "undefined") return defaultFilterIdsSnapshot
  const stored = Result.getOrElse(
    Result.try(() => window.localStorage.getItem(storageKeyPrefix + userId)),
    () => null
  )
  return stored ?? defaultFilterIdsSnapshot
}

export function defaultInstancePickerFilterIdsSnapshot(): string {
  return defaultFilterIdsSnapshot
}

export function instancePickerFilterIdsFromSnapshot(
  snapshot: string
): ReadonlyArray<string> {
  return Option.getOrElse(
    decodeStoredFilterIds(snapshot),
    () => defaultInstancePickerFilterIds
  )
}

export function writeInstancePickerFilterIds(
  userId: string,
  filterIds: ReadonlyArray<string>
) {
  if (typeof window === "undefined") return
  Result.try(() => {
    window.localStorage.setItem(
      storageKeyPrefix + userId,
      JSON.stringify(filterIds)
    )
    window.dispatchEvent(new Event(filtersChangedEvent))
  })
}

export function subscribeInstancePickerFilterIds(
  listener: () => void
): () => void {
  if (typeof window === "undefined") return () => undefined
  const onStorage = (event: StorageEvent) => {
    if (event.key?.startsWith(storageKeyPrefix)) listener()
  }
  window.addEventListener(filtersChangedEvent, listener)
  window.addEventListener("storage", onStorage)
  return () => {
    window.removeEventListener(filtersChangedEvent, listener)
    window.removeEventListener("storage", onStorage)
  }
}
