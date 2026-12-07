import * as React from "react"

import { Avatar, AvatarFallback } from "@workspace/ui/components/avatar"
import { cn } from "@workspace/ui/lib/utils"

import { IconImage, useUserPictureUrl } from "@/components/icon-image"

interface UserAvatarProps {
  className?: string
  fallbackClassName?: string
  name: string
  /**
   * The picture's digest, or null for none, when the caller knows it, for
   * someone the icon index doesn't list; their picture loads by user ID
   * without it, which browsers keep a few minutes.
   */
  pictureDigest?: string | null
  size?: "default" | "sm" | "lg"
  /** Whose picture to show; initials without one. */
  userId?: string | null
}

/** The signed-in user's avatar; the same as any other user's. */
export const AccountAvatar = React.memo(function AccountAvatar(
  props: UserAvatarProps
) {
  return <UserAvatar {...props} />
})

/** A user's avatar: the picture they chose, or else their initials. */
export const UserAvatar = React.memo(function UserAvatar({
  className,
  fallbackClassName,
  name,
  pictureDigest,
  size = "sm",
  userId,
}: UserAvatarProps) {
  const pictureUrl = useUserPictureUrl(userId, pictureDigest)
  return (
    <Avatar
      aria-hidden="true"
      size={size}
      className={cn("rounded-none", className)}
    >
      {/* Swaps a new picture in once it's loaded, never initials between. */}
      <IconImage
        key={userId ?? ""}
        className="object-cover"
        fallback={
          <AvatarFallback
            className={cn(
              "type-label rounded-none bg-primary/12 font-bold text-primary-ink",
              fallbackClassName
            )}
          >
            {initials(name)}
          </AvatarFallback>
        }
        url={pictureUrl}
      />
    </Avatar>
  )
})

function initials(name: string): string {
  return name
    .split(/\s+/u)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0].toUpperCase())
    .join("")
}
