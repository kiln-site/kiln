import * as React from "react"
import { Boxes, Images, Layers } from "lucide-react"

import type { ScheduleAction } from "@workspace/contracts/schedules"
import { Button } from "@workspace/ui/components/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@workspace/ui/components/dialog"
import { Input } from "@workspace/ui/components/input"

import { CleanUpOption } from "@/components/relay/cleanup-option"
import { ScheduleConfigureButton } from "@/components/schedule-configure-button"

type CleanupAction = Extract<ScheduleAction, { type: "docker_cleanup" }>

const categories = [
  {
    key: "managedImages",
    label: "Managed images",
    title: "Unused managed images",
    description:
      "Keep rollback images and follow each Relay’s grace period for unused images.",
    icon: Images,
  },
  {
    key: "appImages",
    label: "App images",
    title: "Old App deployment images",
    description: "Remove older builds beyond each App’s retention limit.",
    icon: Boxes,
  },
  {
    key: "buildCache",
    label: "Build cache",
    title: "Unused build cache",
    description:
      "Trim cache only when the Relay allows it and disk usage reaches its cleanup threshold.",
    icon: Layers,
  },
] as const

export function dockerCleanupSummary({ selection }: CleanupAction) {
  if (!selection) return "Relay policy"
  const labels = categories
    .filter(({ key }) => selection[key])
    .map(({ label }) => label)
  return [
    labels.join(", "),
    selection.minUsedPercent ? `Disk ≥ ${selection.minUsedPercent}%` : null,
  ]
    .filter(Boolean)
    .join(" · ")
}

type CleanupProps = {
  action: CleanupAction
  onChange: (action: CleanupAction) => void
}

export const ScheduleCleanupStep = React.memo(function ScheduleCleanupStep({
  action,
  onChange,
}: CleanupProps) {
  const [open, setOpen] = React.useState(false)
  return (
    <>
      <ScheduleConfigureButton
        label="Configure Docker Cleanup"
        summary={dockerCleanupSummary(action)}
        onClick={() => setOpen(true)}
      />
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <CleanupForm
            action={action}
            onCancel={() => setOpen(false)}
            onChange={(next) => {
              onChange(next)
              setOpen(false)
            }}
          />
        </DialogContent>
      </Dialog>
    </>
  )
})

function CleanupForm({
  action,
  onCancel,
  onChange,
}: CleanupProps & { onCancel: () => void }) {
  const mode = React.useId()
  const { selection, ...base } = action
  const [custom, setCustom] = React.useState(!!selection)
  const [items, setItems] = React.useState({
    managedImages: selection?.managedImages ?? true,
    appImages: selection?.appImages ?? true,
    buildCache: selection?.buildCache ?? false,
  })
  const [limited, setLimited] = React.useState(!!selection?.minUsedPercent)
  const [threshold, setThreshold] = React.useState(
    String(selection?.minUsedPercent ?? 80)
  )
  const minUsedPercent = Number(threshold)
  const issue = !categories.some(({ key }) => items[key])
    ? "Choose at least one item to clean up."
    : limited &&
        (!Number.isInteger(minUsedPercent) ||
          minUsedPercent < 1 ||
          minUsedPercent > 100)
      ? "Enter a whole percentage from 1 to 100."
      : null

  return (
    <>
      <DialogHeader>
        <DialogTitle>Configure Docker Cleanup</DialogTitle>
        <DialogDescription>
          This step runs in addition to each Relay’s automatic cleanup.
        </DialogDescription>
      </DialogHeader>
      <fieldset className="grid grid-cols-2 gap-2">
        <legend className="sr-only">Cleanup mode</legend>
        {[false, true].map((value) => (
          <label
            key={String(value)}
            className="flex cursor-pointer items-center gap-2 rounded-lg border p-3 text-sm font-medium hover:bg-muted/25 has-checked:border-primary has-checked:bg-primary/5"
          >
            <input
              type="radio"
              className="size-4 shrink-0 accent-primary"
              name={mode}
              checked={custom === value}
              onChange={() => setCustom(value)}
            />
            {value ? "Customize" : "Use Relay policy"}
          </label>
        ))}
      </fieldset>
      {custom ? (
        <div className="grid gap-2">
          {categories.map(({ key, title, icon: Icon, description }) => (
            <CleanUpOption
              key={key}
              checked={items[key]}
              title={title}
              icon={<Icon />}
              onChange={(checked) => setItems({ ...items, [key]: checked })}
            >
              {description}
            </CleanUpOption>
          ))}
          <div className="mt-1 flex items-center justify-between gap-2">
            <label className="flex cursor-pointer items-center gap-2 text-sm">
              <input
                className="size-4 shrink-0 accent-primary"
                type="checkbox"
                checked={limited}
                onChange={(event) => setLimited(event.target.checked)}
              />
              Only when disk usage reaches
            </label>
            <div className="flex items-center gap-1 text-sm">
              <Input
                aria-label="Minimum disk usage percent"
                className="w-20"
                disabled={!limited}
                type="number"
                min={1}
                max={100}
                value={threshold}
                onChange={(event) => setThreshold(event.target.value)}
              />
              %
            </div>
          </div>
          {issue ? (
            <p role="alert" className="type-meta text-destructive">
              {issue}
            </p>
          ) : null}
        </div>
      ) : (
        <p className="type-support text-muted-foreground">
          Each Relay retries leftover container removals, removes old images and
          trims unused build cache according to its current settings.
        </p>
      )}
      <DialogFooter>
        <Button variant="outline" type="button" onClick={onCancel}>
          Cancel
        </Button>
        <Button
          type="button"
          disabled={custom && !!issue}
          onClick={() =>
            onChange(
              custom
                ? {
                    ...base,
                    selection: {
                      ...items,
                      ...(limited ? { minUsedPercent } : {}),
                    },
                  }
                : base
            )
          }
        >
          Save cleanup
        </Button>
      </DialogFooter>
    </>
  )
}
