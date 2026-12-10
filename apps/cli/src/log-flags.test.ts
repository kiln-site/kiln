import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Option } from "effect"
import { afterEach, beforeEach } from "vite-plus/test"

import { sinceWhen } from "./log-flags.js"

const when = (value: string) =>
  Effect.runPromise(sinceWhen(Option.some(value))).then((time) =>
    time ? DateTime.formatIso(time) : undefined
  )

describe("--since", () => {
  // Five hours behind UTC in December, so local and UTC time differ.
  const zone = process.env.TZ
  beforeEach(() => {
    process.env.TZ = "America/New_York"
  })
  afterEach(() => {
    if (zone === undefined) delete process.env.TZ
    else process.env.TZ = zone
  })

  it("reads a time without a zone, or a date alone, as local time", async () => {
    expect(await when("2026-12-09T14:30:00")).toBe("2026-12-09T19:30:00.000Z")
    expect(await when("2026-12-09 14:30")).toBe("2026-12-09T19:30:00.000Z")
    expect(await when("2026-12-09")).toBe("2026-12-09T05:00:00.000Z")
    for (const half of [".5", ".50", ".500"]) {
      expect(await when(`2026-12-09T14:30:00${half}`)).toBe(
        "2026-12-09T19:30:00.500Z"
      )
    }
  })

  it("reads a time with its zone as it says", async () => {
    expect(await when("2026-12-09T14:30:00Z")).toBe("2026-12-09T14:30:00.000Z")
    expect(await when("2026-12-09T14:30:00+02:00")).toBe(
      "2026-12-09T12:30:00.000Z"
    )
  })
})
