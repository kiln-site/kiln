import { describe, expect, it } from "vite-plus/test"

import type { UptimeVantage } from "@/lib/uptime"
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
  self: false,
  state,
})

describe("which Relays check an App", () => {
  const relay = (id: string, uptimeChecks = true, createdBy = "someone") => ({
    createdBy,
    id,
    uptimeChecks,
  })
  const asked = (...connected: Array<ReturnType<typeof relay>>) =>
    chooseVantages({ appId: "app", relayId: "home" }, connected)
      .map(({ id }) => id)
      .sort()

  it("never asks one that was opted out about another Relay's App", () => {
    expect(asked(relay("home"), relay("a"), relay("b", false))).toEqual(["a"])
    expect(asked(relay("a", false), relay("b", false))).toEqual([])
  })

  it("gives nobody a second say while others could tell", () => {
    const many = ["a", "b", "c", "d", "e"].map((id) => relay(id))
    const others = [relay("x", true, "x"), relay("y", true, "y")]
    const chosen = asked(...many, ...others)
    expect(chosen).toHaveLength(3)
    expect(chosen).toEqual(expect.arrayContaining(["x", "y"]))
    expect(asked(...many)).toHaveLength(3)
  })

  it("asks its own only when no other checks uptime", () => {
    expect(asked(relay("home"), relay("a"))).toEqual(["a"])
    expect(asked(relay("home", false), relay("a", false))).toEqual(["home"])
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
