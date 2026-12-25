import * as React from "react"

import { cn } from "@workspace/ui/lib/utils"

import { UserAvatar } from "@/components/account-avatar"
import { RedactedText } from "@/components/redacted-text"
import { useOpenUser } from "@/components/identity-dialog-host"

// A person as Kiln shows them: their picture (initials without one), name,
// and email hidden until clicked. For those who may, clicking them opens
// their dialog, unless `openable` is false where something else does.
export const UserIdentity = React.memo(function UserIdentity({
  accessory,
  avatarClassName,
  className,
  email,
  emailClassName,
  name,
  nameClassName,
  openable = true,
  userId,
}: {
  /** Badges after the name. */
  accessory?: React.ReactNode
  avatarClassName?: string
  className?: string
  /** Only for those who may see it. */
  email?: string | null
  emailClassName?: string
  name: string
  nameClassName?: string
  openable?: boolean
  userId?: string | null
}) {
  const openUser = useOpenUser()
  const open = openable && userId && openUser ? () => openUser(userId) : null
  const nameClass = cn("truncate text-[0.8125rem] font-semibold", nameClassName)
  return (
    <span
      className={cn(
        "flex min-w-0 items-center gap-3",
        // Above a row's stretched link, so a click here opens the person.
        open && "group/user relative z-10",
        className
      )}
    >
      <UserAvatar
        name={name}
        userId={userId}
        className={cn("size-9", avatarClassName)}
      />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-1.5">
          {open ? (
            // Stretched over the whole card; the email sits above it.
            <button
              type="button"
              aria-haspopup="dialog"
              onClick={open}
              className={cn(
                nameClass,
                "min-w-0 cursor-pointer text-left outline-none group-hover/user:underline before:absolute before:inset-0 focus-visible:before:ring-2 focus-visible:before:ring-ring/50"
              )}
            >
              {name}
            </button>
          ) : (
            <span className={nameClass}>{name}</span>
          )}
          {accessory}
        </span>
        {email ? (
          <RedactedText
            label="email address"
            value={email}
            // Padding widens the click target; the negative margin keeps
            // the text where it was.
            className={cn(
              "-mx-1 -my-1 max-w-[calc(100%+0.5rem)] self-start truncate px-1 py-1 font-mono text-xs text-muted-foreground",
              open && "relative",
              emailClassName
            )}
          />
        ) : null}
      </span>
    </span>
  )
})
