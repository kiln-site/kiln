import { describe, expect, it } from "vite-plus/test"
import { validateScheduleCron } from "@workspace/contracts/schedules"

import { schedulePresetCron, schedulePresetFromCron } from "./schedule-timing"

const at = Date.UTC(2026, 0, 15)

describe("schedule presets", () => {
  it("reads the crons presets save", () => {
    expect(schedulePresetFromCron("15 * * * *", "UTC", at)).toEqual({
      kind: "hourly",
      minute: 15,
    })
    expect(schedulePresetFromCron("daily", "UTC", at)).toEqual({
      kind: "daily",
      minutes: 0,
    })
    expect(schedulePresetFromCron("30 14 * * 3", "UTC", at)).toEqual({
      kind: "weekly",
      minutes: 14 * 60 + 30,
      weekday: 3,
    })
    expect(schedulePresetFromCron("0 2 28 * *", "UTC", at)).toEqual({
      kind: "monthly",
      day: 28,
      minutes: 120,
    })
  })

  it("reads back every preset it writes", () => {
    for (const timeZone of ["UTC", "America/New_York", "Asia/Kolkata"]) {
      for (const preset of [
        { kind: "hourly", minute: 45 },
        { kind: "daily", minutes: 23 * 60 + 59 },
        { kind: "weekly", minutes: 30, weekday: 0 },
        { kind: "monthly", day: 14, minutes: 9 * 60 },
      ] as const) {
        const cron = schedulePresetCron(preset, timeZone, at)
        expect(cron).not.toBeNull()
        expect(schedulePresetFromCron(cron ?? "", timeZone, at)).toEqual(preset)
      }
    }
  })

  // Presets are read without the cron parser, so every cron it refuses must
  // stay a custom schedule.
  it("leaves crons the parser refuses as custom", () => {
    for (const cron of [
      "60 * * * *",
      "0 24 * * *",
      "0 0 0 * *",
      "0 0 32 * *",
      "0 0 * * 8",
      "0 0 * * * *",
      "0 0 * *",
      "",
      "every day",
    ]) {
      expect(validateScheduleCron(cron)).toBe(false)
      expect(schedulePresetFromCron(cron, "UTC", at)).toBeNull()
    }
  })

  it("leaves crons presets can't show as custom", () => {
    for (const cron of [
      "*/15 * * * *",
      "10 */6 * * *",
      "0 0 30 * *",
      "0 0 1 1 *",
      "0 0 * * 1-5",
    ]) {
      expect(validateScheduleCron(cron)).toBe(true)
      expect(schedulePresetFromCron(cron, "UTC", at)).toBeNull()
    }
  })
})
