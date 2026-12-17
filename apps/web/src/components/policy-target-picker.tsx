import {
  TargetCountsPopover,
  countTargets,
  accountPickerItem,
  type ListedTarget,
} from "@/components/target-counts-popover"
import { useIsMobile } from "@workspace/ui/hooks/use-mobile"
import { DataTableTextCell } from "@/components/data-table"
import * as React from "react"
import { Tag, Layers, ListFilter, ListX } from "lucide-react"
import { useRouteContext } from "@tanstack/react-router"
import { instanceKind, scopeType, resourceKinds } from "@workspace/contracts"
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
// Tags can also hold Relays and tunnels. Only resource members match policies.
function policyTags(options: Directory) {
  const ids = new Set(options.resource.map((r) => r.id))
  return options.tag.map((tag) => ({
    ...tag,
    kind: "tag" as const,
    members: tag.members.filter((id) => ids.has(id)),
  }))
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
  const tags = new Map(policyTags(options).map((tag) => [tag.id, tag]))
  return (refs: PolicyScopeRef[]) => {
    const matches = new Set<ListedTarget>()
    for (const ref of refs) {
      switch (ref.target) {
        case "user": {
          const user = accounts.get(ref.subject)
          if (user) matches.add(user)
          break
        }
        case "accounts":
          for (const user of accounts.values()) matches.add(user)
          break
        case "relays":
          for (const relay of relays.values()) matches.add(relay)
          break
        case "relay":
        case "resource": {
          const item = (ref.target === "relay" ? relays : resources).get(
            ref.subject
          )
          if (item) matches.add(item)
          break
        }
        case "tag": {
          const tag = tags.get(ref.subject)
          if (!tag) break
          matches.add(tag)
          for (const id of tag.members) {
            const item = resources.get(id)
            if (item) matches.add(item)
          }
          break
        }
        case "kind":
        case "all":
          for (const r of resources.values())
            if (ref.target === "all" || scopeType(r.kind) === ref.subject)
              matches.add(r)
          break
      }
    }
    const targets = [...matches]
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
  const mobile = useIsMobile()
  if (mobile !== compact) return null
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
      add(accountPickerItem(person, name), {
        target: "user",
        subject: person.id,
      })
    }
    if (!accountsOnly) {
      for (const tag of policyTags(options))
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
                : "Search instances, tags or accounts"
            }
          />
        )
      }}
    </InstancePickerField>
  )
}
