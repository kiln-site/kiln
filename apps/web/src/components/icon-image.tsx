import * as React from "react"
import { useQuery } from "@tanstack/react-query"

import { cn } from "@workspace/ui/lib/utils"

import { recoverPromise } from "@/effect/promise"
import {
  iconSubjectKey,
  iconUrl,
  userPictureUrl,
  type IconIndex,
  type IconSubject,
} from "@/lib/icons"
import { iconIndexQueryOptions } from "@/lib/query-options"

/**
 * Where a subject's shown icon loads from, or null when it has none of its
 * own. Each caller watches only its own entry, so another icon changing
 * doesn't render it.
 */
export function useIconUrl(subject: IconSubject | null): string | null {
  const select = React.useCallback(
    (index: IconIndex) => {
      if (!subject) return null
      const digest = index.digests[iconSubjectKey(subject)]
      if (digest) return iconUrl(subject, digest)
      if (subject.kind !== "group") return null
      // Reuse the member's permission-checked URL and cached image.
      const member = index.groupMembers[subject.id]
      const inherited = member && index.digests[iconSubjectKey(member)]
      return inherited ? iconUrl(member, inherited) : null
    },
    [subject]
  )
  const { data } = useQuery({
    ...iconIndexQueryOptions(),
    enabled: subject !== null,
    notifyOnChangeProps: ["data"],
    select,
  })
  return data ?? null
}

/**
 * Where a user's picture loads from, or null when they have none. The index
 * knows the reader's own and, for administrators, everyone's; anyone else's
 * loads by `knownDigest` when the caller has it, else by user ID, showing
 * initials until it does, or if there's none.
 */
export function useUserPictureUrl(
  userId: string | null | undefined,
  knownDigest?: string | null
) {
  const select = React.useCallback(
    (index: IconIndex) => {
      if (!userId) return null
      const subject: IconSubject = { kind: "user", id: userId }
      const digest = index.digests[iconSubjectKey(subject)]
      if (digest) return iconUrl(subject, digest)
      if (index.everyone || index.selfId === userId) return null
      if (knownDigest === undefined) return userPictureUrl(userId)
      return knownDigest ? iconUrl(subject, knownDigest) : null
    },
    [knownDigest, userId]
  )
  const { data } = useQuery({
    ...iconIndexQueryOptions(),
    enabled: Boolean(userId),
    notifyOnChangeProps: ["data"],
    select,
  })
  return data ?? null
}

/**
 * A subject's own icon, filling its box, or `fallback` while it has none or
 * if it fails to load.
 */
export const SubjectIcon = React.memo(function SubjectIcon({
  className,
  fallback,
  subject,
}: {
  className?: string
  fallback: React.ReactNode
  subject: IconSubject | null
}) {
  // Keyed by subject, so another subject never shows this one's image
  // while its own loads.
  return (
    <IconImage
      key={subject ? iconSubjectKey(subject) : ""}
      className={className}
      fallback={fallback}
      url={useIconUrl(subject)}
    />
  )
})

/**
 * An icon's image, or `fallback` without one. A new image is swapped in
 * once it's decoded, so a change never shows a blank box or the fallback
 * in between.
 */
export function IconImage({
  className,
  fallback,
  url,
}: {
  className?: string
  fallback: React.ReactNode
  url: string | null
}) {
  const [shown, setShown] = React.useState(url)
  const [failed, setFailed] = React.useState<string | null>(null)
  React.useEffect(() => {
    if (url === shown) return
    if (!url) {
      setShown(null)
      return
    }
    let current = true
    const image = new Image()
    image.src = url
    void recoverPromise(
      () => image.decode().then(() => true),
      () => false
    ).then((decoded) => {
      if (!current) return
      setFailed(decoded ? null : url)
      setShown(url)
    })
    return () => {
      current = false
    }
  }, [shown, url])
  if (!shown || failed === shown) return <>{fallback}</>
  return (
    <img
      ref={retryBroken}
      alt=""
      aria-hidden="true"
      className={cn(
        "size-full rounded-[inherit] object-contain data-[small]:[image-rendering:pixelated]",
        className
      )}
      decoding="async"
      draggable={false}
      onError={() => setFailed(shown)}
      onLoad={markSmallIcon}
      src={shown}
    />
  )
}

// An image in the page's first HTML can fail before React listens for it.
// Loading it again lets `onError` hear of it.
function retryBroken(image: HTMLImageElement | null) {
  if (image?.complete && image.naturalWidth === 0)
    image.setAttribute("src", image.src)
}

/**
 * Marks a tiny icon drawn larger than it is, such as a 64-pixel Minecraft
 * server icon, so it's scaled up as crisp pixels rather than blurred.
 */
export function markSmallIcon(event: React.SyntheticEvent<HTMLImageElement>) {
  const image = event.currentTarget
  image.toggleAttribute(
    "data-small",
    image.naturalWidth > 0 &&
      image.naturalWidth <= 64 &&
      image.naturalWidth < image.clientWidth
  )
}
