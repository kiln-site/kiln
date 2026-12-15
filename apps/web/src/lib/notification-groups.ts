import { parseImageReference } from "@/lib/image-tags"
import type { KilnNotification, NotificationContent } from "@/lib/notifications"

export const updateKinds = [
  "instance.brick-update",
  "instance.image-update",
] as const
export type UpdateKind = (typeof updateKinds)[number]
type Update = Extract<NotificationContent, { kind: UpdateKind }>

export function isUpdate(content: NotificationContent): content is Update {
  return (
    content.kind === "instance.brick-update" ||
    content.kind === "instance.image-update"
  )
}

// Tags can point at the same digest. Preserve private registries and ports.
function repository(image: string) {
  const name = image.split("@")[0] ?? image
  const tagged = name.lastIndexOf(":") > name.lastIndexOf("/")
  const reference = parseImageReference(tagged ? name : name + ":latest")
  return reference
    ? reference.registry + "/" + reference.repository
    : tagged
      ? name.slice(0, name.lastIndexOf(":"))
      : name
}

export function notificationGroupKey({
  content,
  id,
}: Pick<KilnNotification, "content" | "id">) {
  switch (content.kind) {
    case "instance.brick-update":
      return content.revisionKey
        ? `brick:${content.revisionKey}:${content.revision}`
        : id
    case "instance.image-update":
      return `image:${repository(content.image)}@${content.digest}`
    default:
      return id
  }
}

// The first (newest) member determines a group's position in the inbox.
export function notificationGroups(rows: readonly KilnNotification[]) {
  const groups = new Map<string, KilnNotification[]>()
  for (const row of rows) {
    const key = notificationGroupKey(row)
    const group = groups.get(key)
    if (group) group.push(row)
    else groups.set(key, [row])
  }
  return [...groups.values()]
}

export function updateReviewHref(kind: UpdateKind) {
  return `/notifications?review=${kind}`
}

const plurals = {
  app: "apps",
  database: "databases",
  instance: "game servers",
  relay: "Relays",
}

// A burst can include several distinct offers of the same kind. Only name a
// revision or tag when it describes every member.
export function updateSummary(
  rows: readonly Pick<KilnNotification, "id" | "content">[]
) {
  const first = rows[0]
  if (!first || !isUpdate(first.content))
    throw new Error("Expected update notifications")
  const content = first.content
  const key = notificationGroupKey(first)
  const shared = rows.every((row) => notificationGroupKey(row) === key)
  const type = content.resource.type
  const sameType = rows.every(
    (row) => isUpdate(row.content) && row.content.resource.type === type
  )
  const count = `${rows.length} ${sameType ? plurals[type] : "instances"}`
  if (shared && content.kind === "instance.brick-update") {
    return {
      title: `${content.brickName} Brick update`,
      detail: `${count} · Revision ${content.revision}`,
    }
  }
  if (shared && content.kind === "instance.image-update") {
    const sameTag = rows.every(
      (row) =>
        row.content.kind === "instance.image-update" &&
        row.content.image === content.image
    )
    return {
      title: "Image update available",
      detail: `${count} · ${sameTag ? content.image : repository(content.image)}`,
    }
  }
  const names = new Set<string>()
  for (const { content: update } of rows) {
    if (isUpdate(update))
      names.add(
        update.kind === "instance.brick-update"
          ? update.brickName
          : update.image
      )
  }
  const labels = [...names]
  const list =
    labels.length > 2
      ? `${labels[0]} and ${labels.length - 1} more`
      : labels.join(" and ")
  return {
    title:
      content.kind === "instance.brick-update"
        ? "Brick updates available"
        : "Image updates available",
    detail: `${count} · ${list}`,
  }
}
