import * as React from "react"

import { Switch } from "@workspace/ui/components/switch"

import { InfoHint } from "@/components/info-page"

/** Whether a Relay checks the uptime of Apps on other Relays. */
export function RelayUptimeToggle({
  checked,
  disabled,
  onChange,
}: {
  checked: boolean
  disabled?: boolean
  onChange: (checked: boolean) => void
}) {
  const id = React.useId()
  return (
    <div className="flex items-center gap-1.5 border border-border/70 bg-background/35 px-3 py-2.5">
      <label htmlFor={id} className="text-[0.8125rem] font-medium">
        Use this Relay for uptime checks
      </label>
      <InfoHint
        openOnHover
        align="start"
        label="About uptime checks"
        title="Checking Apps from outside"
      >
        <p>
          Relays check for each other whether Apps can be reached. About once a
          minute, this one opens the public addresses of its share of the Apps
          on other Relays, including other people's. It never connects to
          private addresses.
        </p>
        <p>
          When this is off, it only checks its own Apps, and only if no other
          Relay can.
        </p>
      </InfoHint>
      <Switch
        id={id}
        className="ml-auto"
        checked={checked}
        disabled={disabled}
        onCheckedChange={onChange}
      />
    </div>
  )
}
