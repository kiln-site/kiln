import { afterEach, expect, it, vi } from "vite-plus/test"

import { createInitialAdministrator } from "@/lib/auth-bootstrap"

// Better Auth is never reached without the code; skip its configuration.
vi.mock("@/lib/auth", () => ({ auth: {} }))

afterEach(() => {
  vi.unstubAllEnvs()
})

// A Relay that installed Hearth gives it a setup code; without it, nobody
// can claim the new installation.
it("refuses to create the initial administrator without the right setup code", async () => {
  vi.stubEnv("KILN_SETUP_TOKEN", "the-code-the-relay-generated")
  const administrator = {
    displayName: "Admin",
    email: "admin@example.test",
    password: "correct horse battery",
  }

  for (const setupToken of [undefined, "", "a-guess"]) {
    await expect(
      createInitialAdministrator({ ...administrator, setupToken })
    ).rejects.toThrow("setup code")
  }
})
