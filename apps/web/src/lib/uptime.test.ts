import { expect, it } from "vite-plus/test"

import { uptimeDefaults, uptimeSettingsSchema } from "@/lib/uptime"

// It's joined to an App's address, so it must never lead to another host.
it("takes only a path on the App's own address", () => {
  const takes = (path: string) =>
    uptimeSettingsSchema.safeParse({ ...uptimeDefaults, path }).success
  expect(takes("/health?full=1")).toBe(true)
  for (const path of [
    "health",
    "//",
    "//other.example.com",
    "/\\other.example.com",
    "https://other.example.com",
    `/${"é".repeat(1_000)}`,
  ])
    expect(takes(path), path).toBe(false)
})
