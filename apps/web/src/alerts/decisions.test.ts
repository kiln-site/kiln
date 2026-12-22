import { describe, expect, it } from "vite-plus/test"

import {
  decideAlerts,
  type AlertOutcome,
  type AlertsPending,
} from "@/alerts/decisions"

const patience = { opensAfterMs: 60_000, recoversAfterMs: 60_000 }
const key = "instance.unhealthy:relay:app"
const condition = {
  key,
  news: true,
  subject: {
    detail: null,
    kind: "instance.unhealthy",
    resource: { id: "app", name: "Shop", relayId: "relay", type: "app" },
    state: "down",
  },
} as const

// Follows one instance through looks 30 seconds apart, and says what each
// look changed.
function follow(
  looks: ReadonlyArray<"wrong" | "old" | AlertOutcome>
): Array<string | null> {
  let pending: AlertsPending = new Map()
  let open = false
  return looks.map((look, index) => {
    const wrong = look === "wrong" || look === "old"
    const decided = decideAlerts({
      now: index * 30_000,
      open: new Set(open ? [key] : []),
      patience,
      pending,
      reading: {
        conditions: wrong ? [{ ...condition, news: look === "wrong" }] : [],
        outcome: () => (wrong ? "unknown" : look),
      },
    })
    pending = decided.pending
    if (decided.opening.length) {
      open = true
      return "opened"
    }
    const [ending] = decided.ending
    if (!ending) return null
    open = false
    return ending.recovered ? "recovered" : "ended"
  })
}

describe("an alert", () => {
  it("opens only once something has been wrong for a while", () => {
    expect(follow(["wrong", "wrong", "wrong", "wrong"])).toEqual([
      null,
      null,
      "opened",
      null,
    ])
    expect(follow(["wrong", "wrong", "recovered", "wrong", "wrong"])).toEqual([
      null,
      null,
      null,
      null,
      null,
    ])
  })

  it("counts a container that keeps restarting as wrong throughout", () => {
    expect(follow(["wrong", "unknown", "wrong"])).toEqual([
      null,
      null,
      "opened",
    ])
  })

  it("recovers only once it has been right for a while", () => {
    const opened = ["wrong", "wrong", "wrong"] as const
    expect(
      follow([...opened, "recovered", "wrong", "recovered", "recovered"]).slice(
        3
      )
    ).toEqual([null, null, null, null])
    expect(
      follow([...opened, "recovered", "recovered", "recovered"]).slice(3)
    ).toEqual([null, null, "recovered"])
  })

  it("stays open while nothing is known, as when its Relay is away", () => {
    const opened = ["wrong", "wrong", "wrong"] as const
    expect(
      follow([...opened, "unknown", "unknown", "unknown", "unknown"]).slice(3)
    ).toEqual([null, null, null, null])
  })

  it("ends at once, without recovering, when someone stops it", () => {
    expect(follow(["wrong", "wrong", "wrong", "ended"]).at(-1)).toBe("ended")
  })

  it("isn't opened by something long past", () => {
    expect(follow(["old", "old", "old", "old"])).toEqual([
      null,
      null,
      null,
      null,
    ])
  })
})
