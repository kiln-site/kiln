import { uptimeCheckSchema } from "@workspace/contracts"
import { Effect } from "effect"
import { expect, it } from "vite-plus/test"

import { checkUptime } from "./uptime-check.js"

// The address is an App's on another Relay, whose owner chooses where its
// name points, so a check must never reach this Relay's own network.
it("never asks an address inside its own network", async () => {
  const urls = [
    "https://127.0.0.1/",
    "https://localhost/",
    "https://[::1]/",
    "https://[::ffff:127.0.0.1]/",
    "https://169.254.169.254/latest/meta-data/",
    "https://2130706433/",
  ]
  const results = await Effect.runPromise(
    checkUptime(
      urls.map((url, index) => ({
        expectedStatus: null,
        id: String(index),
        url,
      }))
    )
  )
  expect(results.map(({ detail, state }) => ({ detail, state }))).toEqual(
    urls.map(() => ({
      detail: "Its address isn't on the internet",
      state: "unknown",
    }))
  )
})

it("takes only an HTTPS address without credentials", () => {
  const takes = (url: string) =>
    uptimeCheckSchema.safeParse({ expectedStatus: null, id: "app", url })
      .success
  expect(takes("https://shop.example.com/health")).toBe(true)
  for (const url of [
    "http://shop.example.com",
    "file:///etc/passwd",
    "https://user:secret@shop.example.com",
    // Hearth reads these from a Relay, so they mustn't throw.
    "https://",
    "https://shop example",
    "https://[::zz]/",
  ]) {
    expect(takes(url), url).toBe(false)
  }
})
