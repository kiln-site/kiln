import {
  notificationGroupKey,
  updateKinds,
  type UpdateKind,
} from "@/lib/notification-groups"
import type { KilnNotification } from "@/lib/notifications"

interface Burst {
  id: string
  rows: KilnNotification[]
  timer?: ReturnType<typeof setTimeout>
}

// Wait once at the start of a burst. Checks arrive over multiple cache
// refreshes. Later arrivals update a visible toast in place, and settling
// one offer leaves the others on screen.
export function createUpdateToasts(
  show: (
    kind: UpdateKind,
    id: string,
    rows: KilnNotification[],
    closed: () => void,
    arrived: string[]
  ) => void,
  dismiss: (id: string) => void
) {
  const bursts = new Map<UpdateKind, Burst>()
  function render(kind: UpdateKind, burst: Burst, added: KilnNotification[]) {
    show(
      kind,
      burst.id,
      burst.rows,
      () => {
        if (bursts.get(kind) === burst) bursts.delete(kind)
      },
      added.map((row) => row.id)
    )
  }
  function remove(kind: UpdateKind, burst: Burst) {
    if (bursts.get(kind) !== burst) return
    bursts.delete(kind)
    if (burst.timer) clearTimeout(burst.timer)
    else dismiss(burst.id)
  }
  function refresh(
    arrived: readonly KilnNotification[],
    unread: ReadonlyMap<string, KilnNotification>
  ) {
    // The next instance on the same release can be checked a sweep later.
    // Count it in a live toast, but don't start a new one for an unread
    // group. Read state and settlement reset this without another timer.
    for (const kind of updateKinds) {
      const incoming = arrived.filter((row) => row.content.kind === kind)
      const burst = bursts.get(kind)
      const added = incoming.length
        ? unannounced(incoming, unread, burst)
        : incoming
      if (!burst) {
        const first = added[0]
        if (!first) continue
        const next: Burst = { id: first.id, rows: added }
        bursts.set(kind, next)
        next.timer = setTimeout(() => {
          next.timer = undefined
          render(kind, next, next.rows)
        }, 1500)
        continue
      }
      const kept = burst.rows.filter((row) => unread.has(row.id))
      if (!added.length && kept.length === burst.rows.length) continue
      burst.rows = [...added, ...kept]
      if (!burst.rows.length) remove(kind, burst)
      else if (!burst.timer) render(kind, burst, added)
    }
  }
  return {
    refresh,
    dispose: () => {
      for (const [kind, burst] of bursts) remove(kind, burst)
    },
  }
}

function unannounced(
  incoming: KilnNotification[],
  unread: ReadonlyMap<string, KilnNotification>,
  burst: Burst | undefined
) {
  const ids = new Set(incoming.map((row) => row.id))
  const existing = new Set<string>()
  for (const row of unread.values()) {
    if (row.content.kind === incoming[0]?.content.kind && !ids.has(row.id))
      existing.add(notificationGroupKey(row))
  }
  for (const row of burst?.rows ?? [])
    existing.delete(notificationGroupKey(row))
  return incoming.filter((row) => !existing.has(notificationGroupKey(row)))
}
