import { updateKinds, type UpdateKind } from "@/lib/notification-groups"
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
    unread: ReadonlySet<string>
  ) {
    for (const kind of updateKinds) {
      const added = arrived.filter((row) => row.content.kind === kind)
      const burst = bursts.get(kind)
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
