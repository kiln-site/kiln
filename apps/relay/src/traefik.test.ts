import { relayInstanceWebRoutesSchema } from "@workspace/contracts"
import { expect, it } from "vite-plus/test"

import type { RelayStoredWebRoute } from "./effect/state.js"
import { testRelayConfig } from "./test/fixtures.js"
import { isPlatformHostname, platformHostnameClaim } from "./traefik.js"

const route: RelayStoredWebRoute = {
  hostname: "donutsmp.example.com",
  id: "b00d4423",
  instanceId: "a".repeat(12),
  name: "Live Map",
  path: "/map",
  stripPrefix: true,
  compress: true,
  httpsRedirect: true,
  redirect: null,
  www: "none",
  targetPort: 8080,
}

it("rejects paths that can escape a Traefik rule literal", () => {
  expect(() =>
    relayInstanceWebRoutesSchema.parse([
      { ...route, path: "/map`) || Host(`relay.example.com`)" },
    ])
  ).toThrow("routing metacharacters")
})

// A path route there would win over Hearth's router, and take the requests
// of whoever is signed in.
it("refuses Hearth's hostname to routes and databases, however it's written", () => {
  const config = testRelayConfig("/data", { KILN_RELAY_PROXY: "hearth" })
  config.platformEdge = {
    host: "Kiln.Example.com.",
    network: "kiln-platform",
    upstream: "http://kiln-hearth:3000",
  }
  expect(
    platformHostnameClaim(config, {
      ...route,
      hostname: "kiln.example.com",
      path: "/api",
    })
  ).toBe("kiln.example.com")
  expect(
    platformHostnameClaim(config, {
      ...route,
      hostname: "www.kiln.example.com",
      www: "redirect",
    })
  ).toBe("kiln.example.com")
  expect(platformHostnameClaim(config, route)).toBeUndefined()
  expect(isPlatformHostname(config, "KILN.example.com")).toBe(true)
})
