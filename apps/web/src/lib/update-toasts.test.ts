import { afterEach, expect, it, vi } from "vite-plus/test"
import type { KilnNotification } from "@/lib/notifications"
import { notificationGroups } from "@/lib/notification-groups"
import { createUpdateToasts } from "@/lib/update-toasts"

const resource = {
  id: "db",
  name: "Database",
  relayId: "relay",
  type: "database",
} as const
function brick(id: string, revisionKey?: string): KilnNotification {
  return {
    id,
    createdAt: 0,
    readAt: null,
    content: {
      kind: "instance.brick-update",
      brickName: "MariaDB",
      revisionKey,
      revision: 3,
      resource: { ...resource, id },
    },
  }
}

function image(id: string, name: string, digest: string): KilnNotification {
  return {
    id,
    createdAt: 0,
    readAt: null,
    content: {
      kind: "instance.image-update",
      image: name,
      digest,
      resource: { ...resource, id },
    },
  }
}

it("groups shared offers without conflating matching names, private registries, or older rows", () => {
  const rows = [
    brick("a", "origin"),
    brick("b", "fork"),
    brick("c"),
    brick("d"),
    brick("e", "origin"),
    image("f", "mysql:8", "v1"),
    image("g", "docker.io/library/mysql:latest", "v1"),
    image("h", "mysql:8", "v2"),
    image("i", "registry:5000/mysql:8", "v1"),
    image("j", "registry:6000/mysql:8", "v1"),
  ]
  expect(
    notificationGroups(rows).map((group) => group.map((row) => row.id))
  ).toEqual([["a", "e"], ["b"], ["c"], ["d"], ["f", "g"], ["h"], ["i"], ["j"]])
})

afterEach(() => {
  vi.useRealTimers()
})

it("folds arrivals across refreshes, removes settled offers and forgets dismissed bursts", () => {
  vi.useFakeTimers()
  const visible = new Map<string, string[]>()
  const acknowledged: string[] = []
  let close = () => {}
  const toasts = createUpdateToasts(
    (_, id, rows, closed, added) => {
      visible.set(
        id,
        rows.map((row) => row.id)
      )
      acknowledged.push(...added)
      close = () => {
        visible.delete(id)
        closed()
      }
    },
    (id) => visible.delete(id)
  )
  function refresh(
    added: KilnNotification[],
    previous: KilnNotification[] = []
  ) {
    const inbox = [...added, ...previous]
    toasts.refresh(added, new Map(inbox.map((row) => [row.id, row])))
  }
  const a = brick("a", "origin"),
    b = brick("b", "origin"),
    c = brick("c", "origin"),
    d = brick("d", "origin")
  refresh([a, b])
  refresh([c], [b])
  vi.runAllTimers()
  expect([...visible.values()]).toEqual([["c", "b"]])
  refresh([d], [c])
  expect([...visible.values()]).toEqual([["d", "c"]])
  expect(acknowledged).toEqual(["c", "b", "d"])
  close()
  const later = brick("e", "origin")
  refresh([later], [c, d])
  vi.runAllTimers()
  expect(visible.size).toBe(0)
  refresh([brick("f", "next")], [later])
  vi.runAllTimers()
  expect([...visible.values()]).toEqual([["f"]])
  refresh([])
  expect(visible.size).toBe(0)
  refresh([brick("g", "origin")])
  vi.runAllTimers()
  expect([...visible.values()]).toEqual([["g"]])
  refresh([])
  refresh([brick("h", "origin")])
  toasts.dispose()
  vi.runAllTimers()
  expect(visible.size).toBe(0)
})
