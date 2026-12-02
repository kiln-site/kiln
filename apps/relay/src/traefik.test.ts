import { relayInstanceWebRoutesSchema } from "@workspace/contracts"
import { describe, expect, it } from "vite-plus/test"

import type { RelayStoredWebRoute } from "./effect/state.js"

const route: RelayStoredWebRoute = {
  hostname: "donutsmp.example.com",
  id: "b00d4423",
  instanceId: "a".repeat(12),
  name: "Live Map",
  path: "/map",
  stripPrefix: true,
  httpsRedirect: true,
  redirect: null,
  www: "none" as const,
  targetPort: 8080,
}

describe("web route rules", () => {
  it("rejects paths that can escape a Traefik rule literal", () => {
    expect(() =>
      relayInstanceWebRoutesSchema.parse([
        { ...route, path: "/map`) || Host(`relay.example.com`)" },
      ])
    ).toThrow("routing metacharacters")
  })
})
