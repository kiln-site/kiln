import { Effect } from "effect"
import { describe, expect, it } from "vite-plus/test"

import {
  isPublicRemoteAddress,
  isSourceAllowed,
  normalizeSourceCidrs,
} from "./source-policy.js"
import { checkUptime } from "./uptime-check.js"

describe("Relay source policy", () => {
  it("rejects sources outside the allowed ranges, or unknown", () => {
    const policy = normalizeSourceCidrs(["192.0.2.19", "2001:db8::/48"])

    expect(isSourceAllowed("192.0.2.19", policy)).toBe(true)
    expect(isSourceAllowed("192.0.2.20", policy)).toBe(false)
    expect(isSourceAllowed("2001:db8::42", policy)).toBe(true)
    expect(isSourceAllowed("2001:db9::42", policy)).toBe(false)
    expect(isSourceAllowed(undefined, policy)).toBe(false)
  })

  it("takes no address inside a network for one on the internet", () => {
    for (const address of ["8.8.8.8", "::ffff:808:808", "2606:4700:4700::1111"])
      expect(isPublicRemoteAddress(address), address).toBe(true)
    for (const address of [
      "0.0.0.0",
      "127.0.0.1",
      "10.42.0.1",
      "172.16.4.1",
      "192.168.1.1",
      "100.64.0.1",
      "169.254.169.254",
      "::1",
      "fd00::1",
      "fe80::1",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::ffff:169.254.169.254",
      "64:ff9b::7f00:1",
    ])
      expect(isPublicRemoteAddress(address), address).toBe(false)
  })

  // An App's owner on another Relay chooses where its name points.
  it("checks no address inside its own network, by name or written another way", async () => {
    const urls = [
      "https://localhost/",
      "https://[::ffff:127.0.0.1]/",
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
    expect(results.map(({ detail }) => detail)).toEqual(
      urls.map(() => "Its address isn't on the internet")
    )
  })
})
