import {
  InstanceKindCounts,
  type InstanceKindCountValues,
} from "@/components/instance-kind-counts"
import { DataTableTextCell } from "@/components/data-table"
import * as React from "react"
import { Tag, Layers, ListFilter, UserRound } from "lucide-react"
import { useRouteContext } from "@tanstack/react-router"
import { scopeType, resourceKinds } from "@workspace/contracts"
import {
  InstancePickerField,
  PickerCard,
  PickerPlaceholder,
} from "@/components/instance-picker-field"
import {
  InstancePickerContent,
  instancePickerGroups,
  type InstancePickerGroup,
} from "@/components/instance-picker"
import { InstanceCard } from "@/components/instance-card"
import { tagPickerItem } from "@/components/tags"
import { targetPickerItem } from "@/components/target-picker"
import type { AnyPickerItem } from "@/lib/instance-picker-filters"
import { targetLabels, type PolicyScopeRef } from "@/lib/security-policies"
import type { getSecurityPolicies } from "@/server/security-policies"

export type Directory = Awaited<
  ReturnType<typeof getSecurityPolicies>
>["options"]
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
export function policyTargetName(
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
  const kinds = new Map(options.resource.map((r) => [r.id, r.kind]))
  const tags = new Map(options.tag.map((t) => [t.id, t.members]))
  return (refs: PolicyScopeRef[]) => {
    const ids = new Set<string>()
    const users = new Set<string>()
    const counts: Partial<InstanceKindCountValues> = {}
    for (const ref of refs) {
      switch (ref.target) {
        case "user":
          users.add(ref.subject)
          break
        case "accounts":
          counts.accounts = options.user.length
          break
        case "relays":
          counts.relays = options.relay.length
          break
        case "relay":
          if (options.relay.some((r) => r.id === ref.subject))
            ids.add(ref.subject)
          break
        case "resource":
          if (kinds.has(ref.subject)) ids.add(ref.subject)
          break
        case "tag":
          for (const id of tags.get(ref.subject) ?? [])
            if (kinds.has(id)) ids.add(id)
          break
        case "kind":
        case "all":
          for (const r of options.resource)
            if (ref.target === "all" || r.kind === ref.subject) ids.add(r.id)
          break
      }
    }
    if (users.size) counts.accounts = users.size
    if (refs.some((r) => ["tag", "resource", "all", "kind"].includes(r.target)))
      Object.assign(counts, { apps: 0, databases: 0, instances: 0 })
    for (const id of ids) {
      const kind = kinds.get(id)
      const field = kind ? (`${kind}s` as const) : "relays"
      counts[field] = (counts[field] ?? 0) + 1
    }
    const tag = refs.some((r) => r.target === "tag")
    const label = refs
      .map((r) => policyTargetName(r, options, userId))
      .join(", ")
    return { counts, tag, label }
  }
}

export type TargetSummary = ReturnType<ReturnType<typeof policyTargetSummary>>
export function PolicyTargetsCell({ summary }: { summary: TargetSummary }) {
  if (!summary.label)
    return <DataTableTextCell value="—" className="text-muted-foreground" />
  return (
    <div className="grid min-w-0 gap-0.5">
      <div className="flex min-w-0 items-center gap-1.5">
        {summary.tag ? (
          <Tag className="size-3.5 shrink-0 text-muted-foreground" />
        ) : null}
        <DataTableTextCell
          value={summary.label.replace(/^Tag · /, "")}
          title={summary.label}
        />
      </div>
      <span className="type-meta flex items-center gap-2 text-muted-foreground">
        <InstanceKindCounts counts={summary.counts} />
      </span>
    </div>
  )
}
type Item = AnyPickerItem & { scope: PolicyScopeRef }

export function PolicyTargetPicker({
  options,
  selected,
  onChange,
  excludeFrom,
  accountsOnly = false,
}: {
  options: Directory
  selected: PolicyScopeRef[]
  onChange: (refs: PolicyScopeRef[]) => void
  excludeFrom?: PolicyScopeRef
  accountsOnly?: boolean
}) {
  const user = useRouteContext({ from: "/_app", select: ({ user }) => user })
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
      add(
        {
          identity: { kind: "account", id: person.id },
          name,
          key: person.id,
          meta: person.email,
          searchText: person.name + " " + person.email,
          card: (
            <PickerCard
              icon={<UserRound className="size-4" />}
              name={name}
              meta={person.email}
              metaClassName="font-sans"
            />
          ),
        },
        { target: "user", subject: person.id }
      )
    }
    if (!accountsOnly) {
      for (const tag of options.tag)
        add(tagPickerItem(tag, "Follows tag membership"), {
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
  }, [user, options, accountsOnly, excludedKey])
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
            items={items}
            multiple={!!excludeFrom}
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
                : "Search instances, tags or accounts"
            }
          />
        )
      }}
    </InstancePickerField>
  )
}
