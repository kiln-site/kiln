import {
  TargetCountsPopover,
  countTargets,
  accountPickerItem,
  type ListedTarget,
  type TagTarget,
} from "@/components/target-counts-popover"
import { DataTableTextCell } from "@/components/data-table"
import * as React from "react"
import { Tag, Layers, ListFilter, ListX } from "lucide-react"
import { useRouteContext } from "@tanstack/react-router"
import {
  instanceKind,
  scopeType,
  resourceKinds,
} from "@workspace/contracts/instance-kind"
import {
  InstancePickerField,
  PickerCard,
  PickerPlaceholder,
} from "@/components/instance-picker-field"
import {
  InstancePickerContent,
  InstancePickerFooterAction,
  instancePickerGroups,
  type InstancePickerGroup,
} from "@/components/instance-picker"
import { InstanceCard } from "@/components/instance-card"
import { liveTagPickerItem, targetPickerItem } from "@/components/target-picker"
import type { AnyPickerItem } from "@/lib/instance-picker-filters"
import {
  matchesPolicyTarget,
  targetLabels,
  type PolicyScopeRef,
} from "@/lib/security-policies"
import type { getSecurityPolicies } from "@/server/security-policies"

export type Directory = Awaited<
  ReturnType<typeof getSecurityPolicies>
>["options"] & { tag: TagTarget[] }
const key = ({ target, subject }: PolicyScopeRef) => target + ":" + subject
const groups: InstancePickerGroup[] = [
  "all",
  "accounts",
  ...resourceKinds,
  "relay",
]
function groupScope(group: InstancePickerGroup): PolicyScopeRef {
  if (group === "accounts" || group === "all")
    return { target: group, subject: "" }
  if (group === "relay") return { target: "relays", subject: "" }
  return { target: "kind", subject: scopeType(group) }
}
function policyTargetName(
  ref: PolicyScopeRef,
  options: Directory,
  userId: string
) {
  if (
    ref.target === "all" ||
    ref.target === "accounts" ||
    ref.target === "relays"
  )
    return targetLabels[ref.target]
  if (ref.target === "kind") {
    const kind = resourceKinds.find((k) => scopeType(k) === ref.subject)
    return kind ? instancePickerGroups[kind].label : targetLabels.kind
  }
  if (ref.target === "user" && ref.subject === userId) return "Your account"
  const name = options[ref.target].find((item) => item.id === ref.subject)?.name
  if (!name) return "Unavailable · " + ref.subject
  return ref.target === "tag" ? "Tag · " + name : name
}
// Index the directory once per query. An instance belonging to two
// excluded tags contributes only once to the totals.
export function policyTargetSummary(options: Directory, userId: string) {
  const relayNames = new Map(options.relay.map((r) => [r.id, r.name]))
  const resources = new Map(
    options.resource.map((r) => [
      r.id,
      {
        ...r,
        kind: instanceKind(r.kind),
        relayName: relayNames.get(r.relayId),
      },
    ])
  )
  const relays = new Map(
    options.relay.map((r) => [
      r.id,
      {
        ...r,
        kind: "relay" as const,
        relayId: r.id,
      },
    ])
  )
  const accounts = new Map(
    options.user.map((u) => [u.id, { ...u, kind: "account" as const }])
  )
  const tags = new Map(options.tag.map((tag) => [tag.id, tag]))
  const membership = new Map(
    options.tag.map((tag) => [tag.id, new Set(tag.members)])
  )
  const hasTag = (id: string, tagId: string) =>
    membership.get(tagId)?.has(id) ?? false
  const instances = [...relays.values(), ...resources.values()].map((item) => ({
    item,
    scope: {
      resourceId: item.id,
      relayId: item.relayId,
      resourceType: scopeType(item.kind),
    },
  }))
  const byId = new Map(instances.map((entry) => [entry.item.id, entry]))
  const resolved = new Map<string, ListedTarget[]>()
  function resolve(ref: PolicyScopeRef) {
    const cached = resolved.get(key(ref))
    if (cached) return cached
    const result: ListedTarget[] = []
    if (ref.target === "user" || ref.target === "accounts") {
      const candidates =
        ref.target === "user" ? [accounts.get(ref.subject)] : accounts.values()
      for (const user of candidates)
        if (user && matchesPolicyTarget(ref, user.id, undefined, hasTag))
          result.push(user)
    } else {
      const tag = ref.target === "tag" ? tags.get(ref.subject) : undefined
      if (tag) result.push(tag)
      const candidates = tag
        ? tag.members.map((id) => byId.get(id))
        : ref.target === "resource"
          ? [byId.get(ref.subject)]
          : instances
      for (const entry of candidates)
        if (entry && matchesPolicyTarget(ref, undefined, entry.scope, hasTag))
          result.push(entry.item)
    }
    resolved.set(key(ref), result)
    return result
  }
  return (refs: PolicyScopeRef[]) => {
    const targets = [...new Set(refs.flatMap(resolve))]
    const counts = countTargets(targets, {
      ...(refs.some((r) => ["resource", "all", "kind"].includes(r.target)) && {
        apps: 0,
        databases: 0,
        instances: 0,
      }),
      ...(refs.some((r) => r.target === "relays" || r.target === "relay") && {
        relays: 0,
      }),
      ...(refs.some((r) => r.target === "accounts" || r.target === "user") && {
        accounts: 0,
      }),
    })
    const names = refs.map((r) => policyTargetName(r, options, userId))
    const tag = refs[0]?.target === "tag"
    const first = tag ? names[0]?.replace(/^Tag · /, "") : names[0]
    return { counts, targets, tag, names, first, label: names.join(", ") }
  }
}

export type TargetSummary = ReturnType<ReturnType<typeof policyTargetSummary>>
export function PolicyTargetsCell({
  summary,
  name,
  excluded = false,
  compact = false,
}: {
  summary: TargetSummary
  name: string
  excluded?: boolean
  compact?: boolean
}) {
  if (!summary.label)
    return <DataTableTextCell value="—" className="text-muted-foreground" />
  return (
    <TargetCountsPopover
      name={name}
      title={excluded ? "Excluded targets" : "Targets"}
      counts={summary.counts}
      targets={summary.targets}
      compact={compact}
      label={
        <span className="flex max-w-full min-w-0 items-center gap-1 md:gap-1.5">
          {compact && excluded && (
            <>
              <span className="min-[420px]:hidden">−</span>
              <span className="hidden min-[420px]:inline">Except</span>
            </>
          )}
          {summary.tag && <Tag className="size-3.5 shrink-0 lg:hidden" />}
          <span className="truncate text-foreground">{summary.first}</span>
          {summary.names.length > 1 && (
            <span className="shrink-0">+{summary.names.length - 1}</span>
          )}
        </span>
      }
    />
  )
}
type Item = AnyPickerItem & { scope: PolicyScopeRef }

export function PolicyTargetPicker({
  options,
  selected,
  onChange,
  excludeFrom,
  accountsOnly = false,
  creationOnly = false,
}: {
  options: Directory
  selected: PolicyScopeRef[]
  onChange: (refs: PolicyScopeRef[]) => void
  excludeFrom?: PolicyScopeRef
  accountsOnly?: boolean
  // Only what a new instance already has: no tags or instances.
  creationOnly?: boolean
}) {
  const user = useRouteContext({
    from: "/_app",
    select: ({ user }) => ({
      id: user.id,
      name: user.name,
      email: user.email,
    }),
  })
  const label = excludeFrom ? "Exclude targets" : "Target"
  const excludedKey = excludeFrom && key(excludeFrom)
  const items = React.useMemo(() => {
    const rows: Item[] = []
    function add(item: AnyPickerItem, scope: PolicyScopeRef) {
      if (excludedKey === key(scope)) return
      rows.push({ ...item, key: key(scope), scope })
    }
    for (const person of [
      user,
      ...options.user.filter((u) => u.id !== user.id),
    ]) {
      const name = person.id === user.id ? "Your account" : person.name
      add(accountPickerItem(person, name), {
        target: "user",
        subject: person.id,
      })
    }
    if (!accountsOnly) {
      if (!creationOnly)
        for (const tag of options.tag)
          add(liveTagPickerItem(tag, tag.members.length), {
            target: "tag",
            subject: tag.id,
          })
      const names = new Map(options.relay.map((r) => [r.id, r.name]))
      for (const relay of options.relay)
        add(
          targetPickerItem({
            ...relay,
            kind: "relay",
            key: relay.id,
            relayId: relay.id,
            relayName: relay.name,
          }),
          { target: "relay", subject: relay.id }
        )
      if (!creationOnly)
        for (const r of options.resource)
          add(
            targetPickerItem({
              ...r,
              key: r.id,
              relayName: names.get(r.relayId) ?? r.relayId,
            }),
            { target: "resource", subject: r.id }
          )
    }
    return rows
  }, [user, options, accountsOnly, creationOnly, excludedKey])
  // An excluded account or Relay may have disappeared since the last edit.
  // Keep its selected row available for removal without clearing other choices.
  const shown = React.useMemo(() => {
    if (!excludeFrom || !selected.length) return items
    const available = new Set(items.map((i) => i.key))
    const stale = selected.filter(
      (ref) => ref.target !== "kind" && !available.has(key(ref))
    )
    return [
      ...stale.map((scope): Item => {
        const name = policyTargetName(scope, options, user.id)
        return {
          scope,
          key: key(scope),
          identity: { kind: "group", id: key(scope) },
          name,
          searchText: name,
          meta: "Unavailable",
          card: (
            <PickerCard
              icon={<ListX className="size-4" />}
              name={name}
              meta="Unavailable · Uncheck to remove"
            />
          ),
        }
      }),
      ...items,
    ]
  }, [excludeFrom, items, selected, options, user.id])
  const choices = excludeFrom
    ? accountsOnly
      ? []
      : resourceKinds.filter((k) => key(groupScope(k)) !== excludedKey)
    : groups
  const chosen = new Set(selected.map(key))
  const only = selected.length === 1 ? selected[0] : undefined
  const item = only ? items.find((i) => i.key === key(only)) : undefined
  const names = selected.map((ref) => policyTargetName(ref, options, user.id))
  const identity = item?.identity
  const value =
    item?.card ??
    (item && identity && "relayId" in identity && identity.kind !== "volume" ? (
      <InstanceCard
        instance={identity}
        name={item.name}
        meta={item.meta}
        className="min-w-0 flex-1 text-left"
      />
    ) : selected.length ? (
      <PickerCard
        name={names.length === 1 ? names[0]! : names.length + " exclusions"}
        meta={names.length > 1 ? names.join(", ") : "Includes future matches"}
        icon={<Layers className="size-4" />}
        metaClassName="font-sans"
      />
    ) : (
      <PickerPlaceholder
        icon={<ListFilter className="size-4" />}
        name={excludeFrom ? "No exclusions" : "Choose a target"}
        meta={excludeFrom ? "Optional" : "Instances, tags or accounts"}
      />
    ))
  return (
    <InstancePickerField label={label} title={label} value={value}>
      {(close) => {
        const choose = (ref: PolicyScopeRef) => {
          if (!excludeFrom) {
            onChange([ref])
            close()
            return
          }
          onChange(
            chosen.has(key(ref))
              ? selected.filter((r) => key(r) !== key(ref))
              : [...selected, ref]
          )
        }
        return (
          <InstancePickerContent<Item>
            ariaLabel={label}
            filters="local"
            items={shown}
            multiple={!!excludeFrom}
            footer={
              excludeFrom && selected.length > 0 ? (
                <InstancePickerFooterAction
                  icon={ListX}
                  label="Clear exclusions"
                  onClick={() => onChange([])}
                />
              ) : null
            }
            selectedKeys={chosen}
            scopeGroups={choices}
            selectedGroups={
              new Set(choices.filter((g) => chosen.has(key(groupScope(g)))))
            }
            onSelectGroup={(group) => choose(groupScope(group))}
            onSelect={(item) => choose(item.scope)}
            searchPlaceholder={
              accountsOnly
                ? "Search accounts"
                : creationOnly
                  ? "Search Relays or accounts"
                  : "Search instances, tags or accounts"
            }
          />
        )
      }}
    </InstancePickerField>
  )
}
