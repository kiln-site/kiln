import { describe, expect, it } from "vite-plus/test"

import {
  uptimePreferenceDefaults,
  type UptimePreferences,
  type UptimeVantage,
} from "@/lib/uptime"
import {
  chooseVantages,
  judgeCheck,
  nextStanding,
  pausedStanding,
  relayCheckDue,
  type UptimeStanding,
  type UptimeVerdict,
} from "@/uptime/decisions"

const saw = (state: UptimeVantage["state"], latencyMs = 40): UptimeVantage => ({
  detail: state === "up" ? null : `it was ${state}`,
  latencyMs: state === "up" ? latencyMs : null,
  relayId: "relay",
  state,
})

describe("which Relays check an App", () => {
  const relay = (
    id: string,
    { createdBy = "me", uptimeChecks = true, uptimePool = false } = {}
  ) => ({ createdBy, id, uptimeChecks, uptimePool })
  const kilns = (id: string) =>
    relay(id, { createdBy: "admin", uptimePool: true })
  const asked = (
    relays: Array<ReturnType<typeof relay>>,
    preferences: Partial<UptimePreferences> = {},
    away: ReadonlyArray<string> = []
  ) =>
    chooseVantages(
      { appId: "app", relayId: "home" },
      {
        ownerId: "me",
        preferences: { ...uptimePreferenceDefaults, ...preferences },
      },
      relays,
      {
        connected: ({ id }) => !away.includes(id),
        kilnOwned: ({ createdBy }) => createdBy === "admin",
      }
    )
      ?.map(({ id }) => id)
      .sort()

  it("never asks anyone else's", () => {
    const theirs = relay("x", { createdBy: "x", uptimePool: true })
    const notShared = relay("y", { createdBy: "admin" })
    expect(asked([relay("a"), theirs, notShared])).toEqual(["a"])
    expect(asked([theirs, notShared])).toBeUndefined()
  })

  it("has Kiln's fill in only for as many as are missing", () => {
    const pool = [kilns("k1"), kilns("k2"), kilns("k3")]
    const own = ["a", "b", "c"].map((id) => relay(id))
    expect(asked([...pool, ...own])).toEqual(["a", "b", "c"])
    const filled = asked([...pool, relay("a"), relay("b")])
    expect(filled).toHaveLength(3)
    expect(filled).toEqual(expect.arrayContaining(["a", "b"]))
    expect(asked([...pool, relay("a")], { relays: 1 })).toEqual(["a"])
  })

  it("asks none of Kiln's when its owner doesn't want them", () => {
    const pool = [kilns("k1"), kilns("k2")]
    expect(asked([...pool, relay("a")], { kilnRelays: false })).toEqual(["a"])
    expect(
      asked([...pool, relay("home")], { kilnRelays: false })
    ).toBeUndefined()
  })

  it("never asks its own, and tells one that's away from none at all", () => {
    expect(asked([relay("home"), relay("a")])).toEqual(["a"])
    expect(asked([relay("home"), relay("a")], {}, ["a"])).toEqual([])
    expect(
      asked([relay("home"), relay("a", { uptimeChecks: false })])
    ).toBeUndefined()
  })
})

describe("what several Relays saw", () => {
  it("is down only when most of those that can tell say so", () => {
    const states = (...seen: Array<UptimeVantage["state"]>) =>
      judgeCheck(seen.map((state) => saw(state))).state
    expect(states("up", "up", "down")).toBe("up")
    expect(states("up", "down")).toBe("up")
    expect(states("up", "down", "down")).toBe("down")
    expect(states("unknown", "unknown", "down")).toBe("down")
    expect(states("unknown", "unknown")).toBe("unknown")
    expect(states()).toBe("unknown")
  })
})

// Checks a minute apart, two failures to be down.
function history(...states: Array<UptimeVerdict["state"] | "paused">) {
  let standing: UptimeStanding | null = null
  const counted = { down: 0, up: 0 }
  for (const [minute, state] of states.entries()) {
    if (state === "paused") {
      standing = pausedStanding(standing, minute)
      continue
    }
    const next = nextStanding(
      standing,
      { detail: null, latencyMs: null, state },
      minute,
      2
    )
    standing = next.standing
    counted.down += next.counts.down
    counted.up += next.counts.up
  }
  return { ...counted, since: standing?.since, state: standing?.state }
}

describe("an App's standing", () => {
  it("doesn't call one failed check downtime", () => {
    expect(history("up", "down", "up")).toEqual({
      down: 0,
      since: 0,
      state: "up",
      up: 2,
    })
  })

  it("is down since the first of the failures that made it so", () => {
    expect(history("up", "up", "down", "down", "down")).toEqual({
      down: 3,
      since: 2,
      state: "down",
      up: 2,
    })
  })

  it("isn't down before it was ever reached", () => {
    expect(history("down", "down", "down")).toEqual({
      down: 0,
      since: 0,
      state: "unknown",
      up: 0,
    })
  })

  it("isn't down while it's stopped, nor at once when it starts", () => {
    expect(history("up", "down", "paused", "down")).toMatchObject({
      down: 0,
      state: "unknown",
    })
    expect(history("up", "paused", "down", "down")).toMatchObject({
      down: 2,
      state: "down",
    })
  })

  it("counts nothing while no Relay can tell", () => {
    expect(history("up", "unknown", "down", "unknown", "down")).toMatchObject({
      down: 0,
      up: 1,
    })
  })
})

describe("when a Relay is checked", () => {
  const minute = 60_000
  const up = { detail: null, latencyMs: 5, state: "up" } as const
  const down = { detail: "gone", latencyMs: null, state: "down" } as const
  const after = (reading: typeof up | typeof down, times = 1) => {
    let standing = nextStanding(null, up, 0, 2).standing
    for (let at = 1; at <= times; at += 1)
      standing = nextStanding(standing, reading, at * minute, 2).standing
    return { ...standing, checkedAt: times * minute }
  }

  it("notes a miss at once, then waits to see whether it lasts", () => {
    const seen = after(up)
    expect(relayCheckDue(seen, down, seen.checkedAt + 5_000, minute)).toBe(true)
    const missed = after(down)
    expect(missed.state).toBe("up")
    expect(relayCheckDue(missed, down, missed.checkedAt + 5_000, minute)).toBe(
      false
    )
    expect(relayCheckDue(missed, down, missed.checkedAt + minute, minute)).toBe(
      true
    )
  })

  it("is at once when it's back, even from a drop that wasn't an outage", () => {
    for (const failures of [1, 2]) {
      const seen = after(down, failures)
      expect(relayCheckDue(seen, up, seen.checkedAt + 5_000, minute)).toBe(true)
    }
  })
})
