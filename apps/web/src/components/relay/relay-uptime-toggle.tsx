import * as React from "react"

import { Switch } from "@workspace/ui/components/switch"

import { InfoHint } from "@/components/info-page"

/** Whether a Relay checks the uptime of its owner's Apps on other Relays. */
export function RelayUptimeToggle(props: ToggleProps) {
  return (
    <UptimeToggle {...props} label="Use this Relay for uptime checks">
      <p>
        Your Relays check for each other whether your Apps can be reached. About
        once a minute, this one opens the public addresses of Apps on your other
        Relays. It never connects to private addresses. Other people's Apps are
        checked only from Kiln's own Relays, when an administrator shares them.
      </p>
      <p>
        When this is off, it only checks its own Apps, and only if no other
        Relay can.
      </p>
    </UptimeToggle>
  )
}

/** Whether one of Kiln's own Relays also checks other people's Apps. */
export function RelayUptimePoolToggle(props: ToggleProps) {
  return (
    <UptimeToggle {...props} label="Check other people's Apps too">
      <p>
        When someone has fewer Relays than they want their Apps checked from,
        this one fills in. It opens those Apps' public addresses, never private
        ones.
      </p>
      <p>
        Only administrators can turn this on, and only for a Relay of theirs.
        Anyone can keep Kiln's Relays from checking their Apps in their
        monitoring settings.
      </p>
    </UptimeToggle>
  )
}

interface ToggleProps {
  checked: boolean
  disabled?: boolean
  onChange: (checked: boolean) => void
}

function UptimeToggle({
  checked,
  children,
  disabled,
  label,
  onChange,
}: ToggleProps & { children: React.ReactNode; label: string }) {
  const id = React.useId()
  return (
    <div className="flex items-center gap-1.5 border border-border/70 bg-background/35 px-3 py-2.5">
      <label htmlFor={id} className="text-[0.8125rem] font-medium">
        {label}
      </label>
      <InfoHint
        openOnHover
        align="start"
        label="About uptime checks"
        title="Checking Apps from outside"
      >
        {children}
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
