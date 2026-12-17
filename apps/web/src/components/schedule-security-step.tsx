import * as React from "react"
import {
  scheduleActionAppliesToTarget,
  scheduleActionSupportsTarget,
  type ScheduleAction,
  type ScheduleTarget,
} from "@workspace/contracts/schedules"
import { Button } from "@workspace/ui/components/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@workspace/ui/components/dialog"

import { ScheduleConfigureButton } from "@/components/schedule-configure-button"

type SecurityAction = Extract<ScheduleAction, { type: "security_scan" }>
type Mode = NonNullable<SecurityAction["mode"]>

const labels = {
  scan: "Scan for vulnerabilities",
  inventory: "Refresh software inventory",
  database: "Refresh vulnerability database",
} satisfies Record<Mode, string>

const descriptions = {
  scan: "Check installed software for known vulnerabilities. A Relay scan includes its host and instances.",
  inventory:
    "Collect fresh host packages and discover new images. Select Kiln or a Relay.",
  database:
    "Check for new vulnerability data and rescan all inventories if it changes. Select Kiln.",
} satisfies Record<Mode, string>

export function securityScanSummary(action: SecurityAction) {
  return labels[action.mode ?? "scan"]
}

export const ScheduleSecurityStep = React.memo(function ScheduleSecurityStep({
  action,
  targets,
  onChange,
}: {
  action: SecurityAction
  targets: ReadonlyArray<ScheduleTarget>
  onChange: (action: SecurityAction) => void
}) {
  const [open, setOpen] = React.useState(false)
  const [mode, setMode] = React.useState<Mode>(action.mode ?? "scan")
  const needsTarget = (candidate: Mode) => {
    const next = { ...action, mode: candidate }
    return (
      targets.length > 0 &&
      !targets.some((target) => scheduleActionAppliesToTarget(next, target))
    )
  }
  const available = (candidate: Mode) =>
    targets.length === 0 ||
    targets.some((target) =>
      scheduleActionSupportsTarget(
        { type: "security_scan", mode: candidate },
        target
      )
    )
  return (
    <>
      <ScheduleConfigureButton
        label="Configure Security Scan"
        summary={securityScanSummary(action)}
        warning={needsTarget(action.mode ?? "scan")}
        onClick={() => {
          setMode(action.mode ?? "scan")
          setOpen(true)
        }}
      />
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Configure Security Scan</DialogTitle>
            <DialogDescription>
              This step queues work for the security scanner. Results appear in
              Security.
            </DialogDescription>
          </DialogHeader>
          <div
            role="radiogroup"
            aria-label="Security operation"
            className="grid gap-2"
          >
            {(["scan", "inventory", "database"] as const).map((choice) => (
              <label
                key={choice}
                className="flex cursor-pointer gap-3 rounded-lg border p-3 transition-colors hover:bg-accent/50 has-checked:border-primary has-checked:bg-primary/5 has-focus-visible:ring-2 has-focus-visible:ring-ring has-disabled:cursor-not-allowed has-disabled:opacity-50"
              >
                <input
                  className="mt-1 size-3.5 shrink-0 accent-primary"
                  type="radio"
                  name={action.id}
                  disabled={!available(choice)}
                  checked={mode === choice}
                  onChange={() => setMode(choice)}
                />
                <span className="grid gap-1">
                  <span className="text-sm font-medium">{labels[choice]}</span>
                  <span className="type-support text-muted-foreground">
                    {descriptions[choice]}
                  </span>
                </span>
              </label>
            ))}
          </div>
          {open && available(mode) && needsTarget(mode) ? (
            <p className="type-support text-amber-300 light:text-amber-700">
              After saving, use this step’s target picker to choose{" "}
              {mode === "database"
                ? "Kiln"
                : mode === "inventory"
                  ? "Kiln or a Relay"
                  : "a target"}
              .
            </p>
          ) : null}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setOpen(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              disabled={!available(mode)}
              onClick={() => {
                onChange({ ...action, mode })
                setOpen(false)
              }}
            >
              Save scan
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
})
