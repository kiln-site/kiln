import * as React from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { LoaderCircle } from "lucide-react"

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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@workspace/ui/components/select"
import { showToast } from "@workspace/ui/components/sonner"
import { Switch } from "@workspace/ui/components/switch"
import { cn } from "@workspace/ui/lib/utils"

import { uptimeIntervalLabels } from "@/components/monitoring/uptime-presentation"
import { queryKeys } from "@/lib/query-options"
import {
  uptimeIntervals,
  uptimeSettingsSchema,
  type AppUptime,
} from "@/lib/uptime"
import { saveUptimeSettings } from "@/server/uptime"

// What its owner prefers, which a Select can't have as nothing.
const preferredInterval = "preferred"

/** How an App is checked from outside, or that it isn't. */
export function UptimeSettingsDialog({
  onOpenChange,
  uptime: { app, preferred, settings: saved, url },
}: {
  onOpenChange: (open: boolean) => void
  uptime: Pick<AppUptime, "app" | "preferred" | "settings" | "url">
}) {
  const queryClient = useQueryClient()
  const [draft, setDraft] = React.useState(() => ({
    enabled: saved.enabled,
    expectedStatus: saved.expectedStatus?.toString() ?? "",
    failures: saved.failures?.toString() ?? "",
    intervalSeconds: saved.intervalSeconds?.toString() ?? preferredInterval,
    path: saved.path ?? "",
  }))
  const update = (change: Partial<typeof draft>) =>
    setDraft((current) => ({ ...current, ...change }))
  const drafted = uptimeSettingsSchema.safeParse({
    enabled: draft.enabled,
    expectedStatus: draft.expectedStatus.trim()
      ? Number(draft.expectedStatus)
      : null,
    failures: draft.failures.trim() ? Number(draft.failures) : null,
    intervalSeconds:
      draft.intervalSeconds === preferredInterval
        ? null
        : Number(draft.intervalSeconds),
    path: draft.path.trim() || null,
  })
  // Turned off, the rest can't be put right, and needn't be.
  const read =
    drafted.success || draft.enabled
      ? drafted
      : uptimeSettingsSchema.safeParse({ ...saved, enabled: false })
  const problem = read.success ? null : problemOf(read.error.issues[0]?.path[0])
  const save = useMutation({
    mutationFn: async () => {
      if (!read.success) return
      await saveUptimeSettings({
        data: { appId: app.id, relayId: app.relayId, settings: read.data },
      })
    },
    onError: (error) => {
      showToast({ message: error.message, type: "error" })
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.uptime.all })
      onOpenChange(false)
    },
  })
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Uptime of {app.name}</DialogTitle>
          <DialogDescription>
            Other Relays ask for its public address, as its visitors do.
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault()
            if (read.success && !save.isPending) save.mutate()
          }}
        >
          <label className="flex items-center justify-between gap-4 border px-3 py-2.5">
            <span className="text-[0.8125rem] font-medium">Check this App</span>
            <Switch
              checked={draft.enabled}
              onCheckedChange={(enabled) => update({ enabled })}
            />
          </label>
          <fieldset
            disabled={!draft.enabled}
            className={cn(
              "grid min-w-0 gap-4 sm:grid-cols-2",
              !draft.enabled && "opacity-50"
            )}
          >
            <Field
              label="Path"
              hint="Blank asks for its primary address. Whoever runs a Relay that checks it can see it, so keep secrets out."
            >
              <Input
                className="font-mono"
                placeholder={url ? new URL(url).pathname : "/"}
                spellCheck={false}
                value={draft.path}
                onChange={(event) => update({ path: event.target.value })}
              />
            </Field>
            <Field label="Expected status" hint="Blank takes any under 500.">
              <Input
                className="font-mono"
                inputMode="numeric"
                placeholder="Any"
                value={draft.expectedStatus}
                onChange={(event) =>
                  update({ expectedStatus: event.target.value })
                }
              />
            </Field>
            <Field label="Every">
              <Select
                disabled={!draft.enabled}
                value={draft.intervalSeconds}
                onValueChange={(intervalSeconds) => update({ intervalSeconds })}
              >
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={preferredInterval}>
                    Default (
                    {uptimeIntervalLabels[
                      preferred.intervalSeconds
                    ].toLowerCase()}
                    )
                  </SelectItem>
                  {uptimeIntervals.map((seconds) => (
                    <SelectItem key={seconds} value={String(seconds)}>
                      {uptimeIntervalLabels[seconds]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            <Field label="Down after" hint="Failed checks in a row.">
              <Input
                className="font-mono"
                inputMode="numeric"
                placeholder={String(preferred.failures)}
                value={draft.failures}
                onChange={(event) => update({ failures: event.target.value })}
              />
            </Field>
          </fieldset>
          <DialogFooter className="items-center">
            {problem ? (
              <p className="mr-auto text-xs text-muted-foreground">{problem}</p>
            ) : null}
            <Button
              type="button"
              variant="ghost"
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={!read.success || save.isPending}>
              {save.isPending ? (
                <LoaderCircle className="animate-spin" />
              ) : null}
              Save
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function problemOf(field: PropertyKey | undefined): string {
  switch (field) {
    case "path":
      return "Start the path with one slash"
    case "expectedStatus":
      return "Enter a status from 100 to 599"
    default:
      return "Enter 1 to 10 failed checks"
  }
}

function Field({
  children,
  hint,
  label,
}: {
  children: React.ReactNode
  hint?: string
  label: string
}) {
  return (
    <label className="block min-w-0">
      <span className="type-technical-label mb-2 block truncate text-muted-foreground">
        {label}
      </span>
      {children}
      {hint ? (
        <span className="type-meta mt-1 block text-muted-foreground">
          {hint}
        </span>
      ) : null}
    </label>
  )
}
