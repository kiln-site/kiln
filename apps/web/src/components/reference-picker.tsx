import { availableVariable } from "@/lib/environment-suggestions"
import { useQuery } from "@tanstack/react-query"
import { InstancePickerField } from "@/components/instance-picker-field"
import { InstancePickerContent } from "@/components/instance-picker"
import { library, sourceItem, SourceCard } from "@/components/value-source"
import {
  aliasCandidates,
  sourceField,
  type RequestedField,
  type ValueSource,
} from "@/lib/shared-values"

function sourcePrompt(matches: ValueSource[], offered: ValueSource[]) {
  if (matches.length > 1) return "Multiple matches · Choose a source"
  const first = matches[0]
  if (!first || !offered.includes(first)) return "Choose a source"
  return first.kind === "personal"
    ? "Choose Personal variable"
    : "Select " + first.label
}

// Matching an alias suggests a source. Selecting the identity is the grant.
export function ReferencePicker({
  target,
  request,
  selected,
  select,
  pinned,
}: {
  target: { id?: string; relayId: string }
  request: RequestedField
  selected?: string | undefined
  select: (source: ValueSource) => void
  pinned?: string | undefined
}) {
  const { data } = useQuery(library)
  const sources = data?.sources ?? []
  const { alias, field, name } = request
  const variable = alias === "var"
  const matches = variable
    ? sources.filter(
        (s) =>
          availableVariable(s, target.id, data?.personalAppIds) &&
          s.label === name
      )
    : aliasCandidates(sources, target, alias, field, pinned)
  const matchingIds = new Set(matches.map((s) => s.id))
  const rest = variable
    ? []
    : sources.filter(
        (s) =>
          s.alias &&
          !matchingIds.has(s.id) &&
          s.id !== target.id &&
          sourceField(s, field) &&
          (!pinned || s.id === pinned)
      )
  const offered = [...matches, ...rest].filter(
    (s) => s.kind !== "database" || s.relayId === target.relayId
  )
  const current = offered.find((s) => s.id === selected)
  const items = offered.map(sourceItem)
  return (
    <InstancePickerField
      label={name + " · {{ " + alias + "." + (variable ? name : field) + " }}"}
      title={variable ? "Choose a variable" : "Choose an instance"}
      value={
        current ? (
          <SourceCard source={current} />
        ) : (
          <span className="truncate text-muted-foreground">
            {sourcePrompt(matches, offered)}
          </span>
        )
      }
    >
      {(dismiss) => (
        <div className="flex h-64 max-h-[min(50dvh,var(--radix-popover-content-available-height,50dvh))] min-h-0 flex-col">
          <InstancePickerContent
            items={items}
            selectedKeys={new Set(selected ? [selected] : [])}
            filters="local"
            ariaLabel={variable ? "variables" : "instances"}
            emptyMessage="No eligible sources"
            filterBar={false}
            onSelect={(item) => {
              select(item.source)
              dismiss()
            }}
          />
        </div>
      )}
    </InstancePickerField>
  )
}
