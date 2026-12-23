import * as React from "react"

import { cn } from "@workspace/ui/lib/utils"

import {
  dayMs,
  formatLatency,
  formatUptimeShare,
  hourMs,
  uptimeDays,
  uptimeHours,
  uptimeShare,
  type UptimeBucket,
} from "@/lib/uptime"

const spans = {
  day: { count: uptimeDays, length: dayMs, past: `${uptimeDays} days ago` },
  hour: {
    count: uptimeHours,
    length: hourMs,
    past: `${uptimeHours} hours ago`,
  },
}

const dayFormat = new Intl.DateTimeFormat(undefined, {
  day: "numeric",
  month: "short",
  timeZone: "UTC",
})
const hourFormat = new Intl.DateTimeFormat(undefined, {
  hour: "numeric",
  minute: "2-digit",
})

/**
 * Uptime as a bar for each day or hour, oldest first. Pointing at
 * one says how it went, below the bars.
 */
export const UptimeBars = React.memo(function UptimeBars({
  buckets,
  className,
  span,
}: {
  buckets: ReadonlyArray<UptimeBucket>
  className?: string
  span: keyof typeof spans
}) {
  const { count, length, past } = spans[span]
  const [pointed, setPointed] = React.useState<number | null>(null)
  const slots = React.useMemo(() => {
    const byStart = new Map(buckets.map((bucket) => [bucket.startsAt, bucket]))
    const now = Date.now()
    const last = now - (now % length)
    return Array.from({ length: count }, (_, index) => {
      const startsAt = last - (count - 1 - index) * length
      return { bucket: byStart.get(startsAt), startsAt }
    })
  }, [buckets, count, length])
  const slot = pointed === null ? undefined : slots[pointed]
  const share = uptimeShare(buckets)
  return (
    <div className={cn("min-w-0", className)}>
      <div
        role="img"
        aria-label={
          share === null
            ? "No checks yet"
            : `${formatUptimeShare(share)} uptime since ${past}`
        }
        className="flex h-7 items-stretch"
        onPointerLeave={() => setPointed(null)}
        onPointerMove={(event) => {
          const { left, width } = event.currentTarget.getBoundingClientRect()
          const at = Math.floor(((event.clientX - left) / width) * count)
          setPointed(Math.min(count - 1, Math.max(0, at)))
        }}
      >
        {slots.map(({ bucket, startsAt }, index) => (
          <span key={startsAt} className="flex-1 px-px">
            <span
              className={cn(
                "block h-full rounded-[1px] transition-opacity",
                barColor(bucket),
                pointed !== null && pointed !== index && "opacity-55"
              )}
            />
          </span>
        ))}
      </div>
      <div className="mt-1 flex justify-between gap-2 px-px text-[0.6875rem] leading-4 text-muted-foreground tabular-nums">
        {slot ? (
          <>
            <span>
              {(span === "day" ? dayFormat : hourFormat).format(slot.startsAt)}
            </span>
            <span className="truncate">{describe(slot.bucket)}</span>
          </>
        ) : (
          <>
            <span>{past}</span>
            <span>{span === "day" ? "Today" : "Now"}</span>
          </>
        )}
      </div>
    </div>
  )
})

function barColor(bucket: UptimeBucket | undefined): string {
  const share = bucket ? uptimeShare([bucket]) : null
  if (share === null) return "bg-muted"
  if (share === 1) return "bg-emerald-500/80"
  return share >= 0.95 ? "bg-amber-400" : "bg-destructive"
}

function describe(bucket: UptimeBucket | undefined): string {
  const share = bucket ? uptimeShare([bucket]) : null
  if (!bucket || share === null) return "Not checked"
  const latency =
    bucket.latencyMs === null ? "" : ` · ${formatLatency(bucket.latencyMs)}`
  return `${formatUptimeShare(share)}${latency}`
}
