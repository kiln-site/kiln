import { describe, expect, it, vi } from "vite-plus/test"

import { isHearthOrigin, recoveryOrigins } from "@/lib/environment"

// Hearth is always reached at its machine's addresses, so a wrong saved
// address can't lock everyone out, but only for requests sent there:
// another service at the same IP mustn't pass as Hearth's own page.

vi.stubEnv("KILN_URL", "https://kiln.example.com")
vi.stubEnv("PORT", "3000")

describe("Hearth's origins", () => {
  it("trusts its machine's address only for a request sent there", () => {
    expect(isHearthOrigin("http://127.0.0.1:3000", "127.0.0.1:3000")).toBe(true)
    expect(isHearthOrigin("http://127.0.0.1:3000", "kiln.example.com")).toBe(
      false
    )
    expect(isHearthOrigin("http://localhost:3000", "127.0.0.1:3000")).toBe(
      false
    )
    expect(recoveryOrigins("kiln.example.com")).toEqual([])
  })

  it("always trusts its address", () => {
    expect(isHearthOrigin("https://kiln.example.com", "anything")).toBe(true)
    expect(isHearthOrigin(undefined, "kiln.example.com")).toBe(false)
  })
})
