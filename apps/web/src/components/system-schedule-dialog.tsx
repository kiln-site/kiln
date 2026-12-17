import * as React from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { LockKeyhole } from "lucide-react"
import { nextScheduleOccurrence } from "@workspace/contracts/schedules"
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
import {
  intervalLabel,
  systemCron,
  systemTiming,
  type SystemSchedule,
} from "@/lib/system-schedules"
import { updateSystemTiming } from "@/server/schedules"
import { queryKeys } from "@/lib/query-options"
import {
  timeZoneOffsetMinutes,
  useBrowserTimeZone,
} from "@/lib/schedule-timing"

export function SystemScheduleDialog({
  job,
  schedule,
  onClose,
}: {
  job: SystemSchedule
  schedule: { cron: string; revision: number }
  onClose: () => void
}) {
  const queryClient = useQueryClient()
  const zone = useBrowserTimeZone()
  const [now] = React.useState(Date.now)
  const offset = timeZoneOffsetMinutes(zone, now)
  const [timing, setTiming] = React.useState(() =>
    systemTiming(job, schedule.cron)
  )
  const cron = systemCron(job, timing.interval, timing.offset)
  const next = nextScheduleOccurrence(cron, now)
  const localMinutes = (timing.offset + offset + 1440) % timing.interval
  const update = useMutation({
    mutationFn: () =>
      updateSystemTiming({
        data: { id: job.id, revision: schedule.revision, ...timing },
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.schedules.all })
      showToast({ type: "success", message: "System schedule updated" })
      onClose()
    },
    onError: (error) => showToast({ type: "error", message: error.message }),
  })
  const change = (interval: number, minutes: number) =>
    setTiming({ interval, offset: (minutes - offset + 1440) % interval })
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{job.name}</DialogTitle>
          <DialogDescription>{job.description}</DialogDescription>
        </DialogHeader>
        <div className="grid gap-4">
          <div className="flex gap-2 rounded-md border bg-muted/30 p-3 text-sm text-muted-foreground">
            <LockKeyhole className="mt-0.5 size-4 shrink-0" />
            <p>
              This system schedule stays enabled. You can change when it runs
              across Kiln.
            </p>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="grid gap-1.5">
              <label htmlFor="system-frequency" className="text-sm font-medium">
                Frequency
              </label>
              <Select
                value={String(timing.interval)}
                onValueChange={(value) => change(Number(value), localMinutes)}
              >
                <SelectTrigger id="system-frequency" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {job.intervals.map((n) => (
                    <SelectItem key={n} value={String(n)}>
                      {intervalLabel(n)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="grid gap-1.5">
              <label htmlFor="system-offset" className="text-sm font-medium">
                {timing.interval <= 60 ? "First minute" : "First run"}
              </label>
              {timing.interval <= 60 ? (
                <Select
                  value={String(localMinutes)}
                  onValueChange={(value) =>
                    change(timing.interval, Number(value))
                  }
                >
                  <SelectTrigger id="system-offset" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {Array.from({ length: timing.interval }, (_, minute) => (
                      <SelectItem key={minute} value={String(minute)}>
                        :{String(minute).padStart(2, "0")}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : (
                <Input
                  id="system-offset"
                  type="time"
                  value={timeValue(localMinutes)}
                  max={timeValue(timing.interval - 1)}
                  onChange={(event) => {
                    const value = event.target.valueAsNumber / 60000
                    if (Number.isInteger(value) && value < timing.interval)
                      change(timing.interval, value)
                  }}
                />
              )}
            </div>
          </div>
          <p className="text-sm text-muted-foreground">
            Next run{" "}
            {next.toLocaleString(undefined, {
              weekday: "short",
              hour: "numeric",
              minute: "2-digit",
              timeZoneName: "short",
              timeZone: zone,
            })}
            . Times are saved in UTC.
          </p>
        </div>
        <DialogFooter>
          <Button
            variant="ghost"
            className="mr-auto"
            onClick={() =>
              setTiming({
                interval: job.defaultInterval,
                offset: job.defaultOffset,
              })
            }
          >
            Use defaults
          </Button>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button
            disabled={update.isPending || cron === schedule.cron}
            onClick={() => update.mutate()}
          >
            Save changes
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function timeValue(minutes: number) {
  return [Math.floor(minutes / 60), minutes % 60]
    .map((n) => String(n).padStart(2, "0"))
    .join(":")
}
