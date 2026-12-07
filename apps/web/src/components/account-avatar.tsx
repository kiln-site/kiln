import * as React from "react"

import { Avatar, AvatarFallback } from "@workspace/ui/components/avatar"
import { cn } from "@workspace/ui/lib/utils"

import { IconImage, useUserPictureUrl } from "@/components/icon-image"
import { iconUrl } from "@/lib/icons"

interface UserAvatarProps {
  className?: string
  fallbackClassName?: string
  name: string
  /**
   * The picture's digest when the caller knows it, null for none; otherwise
   * the icon index says, or for someone it doesn't list, their user ID.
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
  const known = pictureDigest !== undefined
  const indexedUrl = useUserPictureUrl(known ? null : userId)
  const pictureUrl = !known
    ? indexedUrl
    : userId && pictureDigest
      ? iconUrl({ kind: "user", id: userId }, pictureDigest)
      : null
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
