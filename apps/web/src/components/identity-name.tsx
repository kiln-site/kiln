import * as React from "react"

import { cn } from "@workspace/ui/lib/utils"

export interface IdentityStatusPresentation {
  detail?: string
  label: string
  /** Not yet known; revealed only if it stays unknown for a moment. */
  pending?: boolean
  pulse?: boolean
  tone: "danger" | "info" | "neutral" | "success" | "warning"
}

export interface IdentityNameProps {
  className?: string
  icon: React.ReactNode
  /** A mark on the icon's top-right corner, opposite its status. */
  iconBadge?: React.ReactNode
  iconClassName?: string
  meta?: React.ReactNode
  metaClassName?: string
  name: string
  nameAccessory?: React.ReactNode
  nameClassName?: string
  /** Shown on hover, for a name nothing else shows whole. */
  nameTitle?: string
  status?: IdentityStatusPresentation
  statusClassName?: string
  textClassName?: string
}

export const IdentityName = React.memo(function IdentityName({
  className,
  icon,
  iconBadge,
  iconClassName,
  meta,
  metaClassName,
  name,
  nameAccessory,
  nameClassName,
  nameTitle,
  status,
  statusClassName,
  textClassName,
}: IdentityNameProps) {
  return (
    <span className={cn("flex min-w-0 items-center gap-2.5", className)}>
      <span
        className={cn(
          "relative grid size-8 shrink-0 place-items-center rounded-md border border-border/70 bg-background/35 text-muted-foreground",
          iconClassName
        )}
      >
        {icon}
        {status ? (
          <IdentityStatus
            className={statusClassName}
            label={status.label}
            pending={status.pending}
            pulse={status.pulse}
            tone={status.tone}
          />
        ) : null}
        {iconBadge}
      </span>
      <span className={cn("min-w-0 flex-1", textClassName)}>
        <span
          className={cn(
            "flex min-w-0 items-center gap-1.5 text-xs font-semibold text-foreground",
            nameClassName
          )}
        >
          <span className="truncate" title={nameTitle}>
            {name}
          </span>
          {nameAccessory}
        </span>
        {meta ? (
          <span
            className={cn(
              "type-meta block truncate text-muted-foreground",
              metaClassName
            )}
          >
            {meta}
          </span>
        ) : null}
      </span>
    </span>
  )
})

const IdentityStatus = React.memo(function IdentityStatus({
  className,
  label,
  pending,
  pulse,
  tone,
}: IdentityStatusPresentation & { className?: string }) {
  // The delayed reveal sits on a wrapper so it does not replace the pulse.
  // The wrapper generates no box, so the icon box still centers its icon.
  return (
    <span className={cn("contents", pending && "reveal-delayed")}>
      <span
        className={cn(
          "absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full ring-2 ring-background",
          statusToneClassName[tone],
          pulse && "animate-pulse",
          className
        )}
        aria-hidden="true"
      />
      <span className="sr-only">Status: {label}</span>
    </span>
  )
})

const statusToneClassName: Record<IdentityStatusPresentation["tone"], string> =
  {
    danger: "bg-destructive",
    info: "bg-sky-400",
    neutral: "bg-muted-foreground/45",
    success: "bg-emerald-400",
    warning: "bg-amber-400",
  }
