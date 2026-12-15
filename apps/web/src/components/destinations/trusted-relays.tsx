import * as React from "react"
import { Globe, Layers, Server } from "lucide-react"
import { relayItem } from "@/components/brick-relay-field"
import {
  InstancePickerContent,
  InstancePickerFooterAction,
} from "@/components/instance-picker"
import {
  InstancePickerField,
  PickerPlaceholder,
} from "@/components/instance-picker-field"
import type { RelayScope } from "@/lib/app-destination"
import type { Relay } from "./model"

export function TrustedRelays({
  relays,
  admin,
}: {
  relays: readonly Relay[]
  admin: boolean
}) {
  const [scope, setScope] = React.useState<RelayScope>([])
  const items = React.useMemo(
    () =>
      relays.map((r) => relayItem({ id: r.relayId, name: r.relayName }, null)),
    [relays]
  )
  const selectedKeys = React.useMemo(
    () => new Set(Array.isArray(scope) ? scope : []),
    [scope]
  )
  const selected = items.filter((i) => selectedKeys.has(i.key))
  const toggle = (keys: readonly string[], checked: boolean) => {
    const next = new Set(selectedKeys)
    for (const key of keys) {
      if (checked) next.add(key)
      else next.delete(key)
    }
    setScope([...next])
  }
  const { name, meta, platform } = scopeDescription(scope, selected)
  return (
    <div className="min-w-0 sm:col-span-2">
      <InstancePickerField
        label="Relay access"
        title="Relay access"
        disabled={!admin && !items.length}
        labelClassName="mb-1.5 block text-xs font-medium"
        value={
          <PickerPlaceholder
            name={name}
            meta={meta}
            icon={
              platform ? (
                <Globe className="size-4" />
              ) : (
                <Server className="size-4" />
              )
            }
          />
        }
      >
        {(close) => (
          <InstancePickerContent
            ariaLabel="Relays"
            items={items}
            multiple
            filterBar={false}
            favoritesFilter={false}
            emptyMessage="No eligible Relays"
            selectedKeys={selectedKeys}
            onSelect={(item) => toggle([item.key], !selectedKeys.has(item.key))}
            onSelectMany={toggle}
            footer={
              <div className="grid sm:grid-cols-2">
                <InstancePickerFooterAction
                  icon={Layers}
                  label="All my Relays"
                  onClick={() => {
                    setScope("account")
                    close()
                  }}
                />
                {admin && (
                  <InstancePickerFooterAction
                    icon={Globe}
                    label="Platform"
                    onClick={() => {
                      setScope("platform")
                      close()
                    }}
                  />
                )}
              </div>
            }
          />
        )}
      </InstancePickerField>
      {Array.isArray(scope) ? (
        selected.map((item) => (
          <input key={item.key} type="hidden" name="relayId" value={item.key} />
        ))
      ) : (
        <input type="hidden" name="relayScope" value={scope} />
      )}
      {platform ? (
        <label className="mt-2 flex items-start gap-2 text-xs leading-relaxed">
          <input
            type="checkbox"
            required
            className="mt-0.5 shrink-0 accent-primary"
          />
          <span>
            I trust all current and future Relay operators and App managers.
            Anyone with host access can read this key and access every user's
            storage it covers.
          </span>
        </label>
      ) : (
        <p className="type-meta mt-1.5 text-muted-foreground">
          A Relay receives the key when an App there uses it. Anyone with host
          access can read it. Losing Relay permissions won’t pause existing
          Apps.
        </p>
      )}
    </div>
  )
}

function scopeDescription(
  scope: RelayScope,
  selected: readonly { name: string; key: string }[]
) {
  const platform = scope === "platform"
  const account = scope === "account"
  const name = platform
    ? "Platform"
    : account
      ? "All my Relays"
      : selected.length === 0
        ? "Choose Relays"
        : selected.length === 1
          ? selected[0]!.name
          : selected.length + " Relays"
  const meta = platform
    ? "All users on current and future Relays they can manage"
    : account
      ? "Current and future Relays where I can manage Apps"
      : selected.length > 1
        ? selected.map((i) => i.name).join(", ")
        : (selected[0]?.key ?? "Select one or more trusted Relays")
  return { name, meta, platform }
}
