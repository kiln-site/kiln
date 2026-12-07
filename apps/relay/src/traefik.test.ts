import { parseYaml, relayInstanceWebRoutesSchema } from "@workspace/contracts"
import { Result } from "effect"
import { describe, expect, it } from "vite-plus/test"

import type { RelayStoredWebRoute } from "./effect/state.js"
import { testRelayConfig } from "./test/fixtures.js"
import { traefikDynamicConfiguration } from "./traefik.js"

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

describe("the Traefik in front of Hearth", () => {
  const gate = { requests: () => true, retry: 0, version: 0 }

  function routers(
    platform: boolean,
    routes: ReadonlyArray<typeof route> = [route],
    host = "kiln.example.com"
  ) {
    const config = testRelayConfig("/data", {
      KILN_RELAY_HOST: "kiln-relay",
      KILN_RELAY_PROXY: "hearth",
    })
    if (platform) {
      config.platformEdge = {
        host,
        network: "kiln-platform",
        upstream: "http://kiln-hearth:3000",
      }
    }
    const configuration = Result.getOrThrow(
      parseYaml(
        traefikDynamicConfiguration(
          config,
          routes,
          { acmeEmail: null, mode: "hearth", traefikImage: "traefik:v3.7.13" },
          gate
        )
      )
    ) as { http: { routers: Record<string, { rule: string }> | null } }
    return Object.entries(configuration.http.routers ?? {})
  }

  // Regression: the Relay that runs Kiln stays in Hearth mode, and its
  // Traefik served only Hearth, so Apps on the same machine had no domains.
  it("serves the machine's web routes beside Hearth, but not the Relay itself", () => {
    const served = routers(true)
    expect(served.map(([name]) => name)).toContain("kiln-hearth")
    expect(
      served.some(([, router]) => router.rule.includes(route.hostname))
    ).toBe(true)
    expect(served.some(([name]) => name.startsWith("kiln-relay"))).toBe(false)
  })

  // A path route on Hearth's own hostname would win over Hearth's router.
  it.each(["kiln.example.com", "Kiln.Example.com."])(
    "never routes Hearth's hostname (%s) to an instance",
    (host) => {
      const takeover = {
        ...route,
        hostname: "kiln.example.com",
        id: "c00d4423",
        path: "/api",
      }
      const viaWww = {
        ...route,
        hostname: "www.kiln.example.com",
        id: "d00d4423",
        instanceId: "b".repeat(12),
        www: "redirect" as const,
      }
      const served = routers(true, [route, takeover, viaWww], host)
      const claims = served.filter(
        ([name, router]) =>
          name !== "kiln-hearth" && router.rule.includes("`kiln.example.com`")
      )
      expect(claims).toEqual([])
      expect(
        served.some(([, router]) => router.rule.includes(route.hostname))
      ).toBe(true)
    }
  )

  it("serves nothing for a Relay in Hearth mode without it", () => {
    expect(routers(false)).toEqual([])
  })
})
