import {
  BrickWall,
  GitBranch,
  Rocket,
  Variable,
  Tag,
  UserRound,
} from "lucide-react"
import { showToast } from "@workspace/ui/components/sonner"
import { IdentityName } from "@/components/identity-name"
import { InstanceCard } from "@/components/instance-card"
import { PickerCard } from "@/components/instance-picker-field"
import {
  AppKindIcon,
  GroupKindIcon,
  RelayKindIcon,
} from "@/components/instance-kind-icon"
import type { AnyPickerItem } from "@/lib/instance-picker-filters"
import { HearthMark } from "@/components/hearth-mark"
import { contextLabels, type ContextKey } from "@/lib/environment-suggestions"
import { fieldLabels, type ValueSource } from "@/lib/shared-values"
import { queryKeys } from "@/lib/query-options"
import { getValueLibrary } from "@/server/shared-values"

export const sharedValuesKey = queryKeys.sharedValues
export const library = {
  queryKey: sharedValuesKey,
  queryFn: ({ signal }: { signal: AbortSignal }) => getValueLibrary({ signal }),
  staleTime: 0,
}
export type Library = Awaited<ReturnType<typeof getValueLibrary>>
export type Scope = Library["scopes"][number]
export function fail(error: unknown) {
  showToast({
    type: "error",
    message:
      error instanceof Error
        ? error.message
        : "Could not complete the request.",
  })
}
export function saved(source: ValueSource) {
  return source.scope !== undefined
}
export function sourceIdentity(s: ValueSource): AnyPickerItem["identity"] {
  if (
    !s.scope &&
    s.relayId &&
    (s.kind === "node" ||
      s.kind === "app" ||
      s.kind === "server" ||
      s.kind === "database")
  )
    return {
      kind: s.kind === "node" ? "relay" : s.kind,
      id: s.id,
      relayId: s.relayId,
    }
  return { kind: "variable", id: s.id }
}
function sourceMeta(source: ValueSource) {
  if (saved(source)) return source.context
  return source.kind === "node"
    ? source.id
    : source.id +
        " · " +
        (source.alias && !source.context.startsWith(source.alias + " · ")
          ? source.alias + " · "
          : "") +
        source.context
}

// The environment shows the field alongside its owner. Leave the full
// ID, status and other metadata in the source picker.
const appearance = {
  className: "gap-2 text-left",
  iconClassName: "size-4 border-0 bg-transparent",
  nameClassName: "type-control-sm font-medium",
}

const contextIcons = {
  self: AppKindIcon,
  relay: RelayKindIcon,
  group: GroupKindIcon,
  account: UserRound,
  git: GitBranch,
  deploy: Rocket,
  kiln: HearthMark,
  brick: BrickWall,
} satisfies Record<ContextKey, React.ComponentType<{ className: string }>>

export function InlineContext({ context }: { context: ContextKey }) {
  const Icon = contextIcons[context]
  return (
    <IdentityName
      {...appearance}
      name={contextLabels[context]}
      icon={<Icon className="size-4" />}
    />
  )
}

export function InlineSource({ source }: { source: ValueSource }) {
  const identity = sourceIdentity(source)
  if (identity.kind === "variable")
    return (
      <IdentityName
        {...appearance}
        className={appearance.className + " max-w-[42%] shrink-0"}
        name={source.context}
        icon={<Variable className="size-4" />}
      />
    )
  if ("relayId" in identity && identity.kind !== "volume")
    return (
      <InstanceCard
        {...appearance}
        instance={identity}
        name={source.label}
        meta={null}
        showFavorite={false}
        showStatus={false}
      />
    )
  return null
}

export function SourceCard({ source }: { source: ValueSource }) {
  const identity = sourceIdentity(source)
  if (identity.kind === "variable")
    return (
      <PickerCard
        name={source.label}
        icon={<Variable className="size-4" />}
        meta={sourceMeta(source)}
        metaClassName="font-sans"
      />
    )
  if ("relayId" in identity && identity.kind !== "volume")
    return (
      <InstanceCard
        instance={identity}
        name={source.label}
        meta={sourceMeta(source)}
        showFavorite={false}
        className="min-w-0 flex-1 gap-2 text-left"
        nameClassName="type-control-sm"
      />
    )
  return null
}
export function sourceItem(source: ValueSource) {
  return {
    identity: sourceIdentity(source),
    key: source.id,
    name: source.label,
    meta: sourceMeta(source),
    searchText:
      (source.alias ?? "") +
      " " +
      source.fields.map((f) => fieldLabels[f]).join(" "),
    card: saved(source) ? <SourceCard source={source} /> : undefined,
    source,
  } satisfies AnyPickerItem & { source: ValueSource }
}
export const none = new Set<string>()
export function ScopeCard({ scope }: { scope: Scope }) {
  const Icon =
    scope.kind === "tag"
      ? Tag
      : scope.kind === "app"
        ? AppKindIcon
        : scope.kind === "group"
          ? GroupKindIcon
          : scope.kind === "relay"
            ? RelayKindIcon
            : UserRound
  return (
    <PickerCard
      icon={<Icon className="size-4" />}
      name={scope.label}
      metaClassName="font-sans"
      meta={
        scope.kind === "tag"
          ? "Tagged Apps"
          : scope.kind === "personal"
            ? "Only you and Apps you choose"
            : (scope.kind === "relay"
                ? "Relay"
                : scope.kind === "app"
                  ? "App"
                  : "Group") +
              " · " +
              scope.id
      }
    />
  )
}
