import { parseYaml, relayInstanceWebRoutesSchema } from "@workspace/contracts"
import { Result } from "effect"
import { describe, expect, it } from "vite-plus/test"

import type { RelayStoredWebRoute } from "./effect/state.js"
import { testRelayConfig } from "./test/fixtures.js"
import {
  isPlatformHostname,
  platformHostnameClaim,
  traefikDynamicConfiguration,
} from "./traefik.js"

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

  function routers(platform: boolean) {
    const config = testRelayConfig("/data", {
      KILN_RELAY_HOST: "kiln-relay",
      KILN_RELAY_PROXY: "hearth",
    })
    if (platform) {
      config.platformEdge = {
        host: "kiln.example.com",
        network: "kiln-platform",
        upstream: "http://kiln-hearth:3000",
      }
    }
    const configuration = Result.getOrThrow(
      parseYaml(
        traefikDynamicConfiguration(
          config,
          [route],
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

  // Nothing else may take Hearth's hostname: a path route there would win
  // over Hearth's router.
  it.each(["kiln.example.com", "Kiln.Example.com."])(
    "refuses Hearth's hostname (%s) to routes and databases",
    (host) => {
      const config = testRelayConfig("/data", { KILN_RELAY_PROXY: "hearth" })
      config.platformEdge = {
        host,
        network: "kiln-platform",
        upstream: "http://kiln-hearth:3000",
      }
      const onHearth = { ...route, hostname: "kiln.example.com", path: "/api" }
      const viaWww = {
        ...route,
        hostname: "www.kiln.example.com",
        www: "redirect" as const,
      }
      expect(platformHostnameClaim(config, onHearth)).toBe("kiln.example.com")
      expect(platformHostnameClaim(config, viaWww)).toBe("kiln.example.com")
      expect(platformHostnameClaim(config, route)).toBeUndefined()
      expect(isPlatformHostname(config, "KILN.example.com")).toBe(true)
      expect(isPlatformHostname(config, "db.kiln.example.com")).toBe(false)
    }
  )

  function served(
    traefikImage: string,
    routes: ReadonlyArray<RelayStoredWebRoute>
  ) {
    const config = testRelayConfig("/data", { KILN_RELAY_PROXY: "hearth" })
    config.platformEdge = {
      host: "kiln.example.com",
      network: "kiln-platform",
      upstream: "http://kiln-hearth:3000",
    }
    const { http } = Result.getOrThrow(
      parseYaml(
        traefikDynamicConfiguration(
          config,
          routes,
          { acmeEmail: null, mode: "hearth", traefikImage },
          gate
        )
      )
    ) as {
      http: {
        middlewares: Record<string, object> | null
        routers: Record<string, { middlewares?: Array<string>; rule: string }>
      }
    }
    // The names of what a compressing router runs, by the hostname it serves.
    const compressing = Object.entries(http.middlewares ?? {})
      .filter(([, middleware]) => "compress" in middleware)
      .map(([name]) => name)
    return {
      compressing,
      compresses: (hostname: string) =>
        Object.values(http.routers).some(
          (router) =>
            router.rule.includes(hostname) &&
            router.middlewares?.some((name) => compressing.includes(name))
        ),
    }
  }

  it("compresses Hearth and each route that asks for it", () => {
    const { compresses } = served("traefik:v3.7.13", [
      route,
      {
        ...route,
        compress: false,
        hostname: "raw.example.com",
        id: "decafbad",
      },
    ])
    expect(compresses("kiln.example.com")).toBe(true)
    expect(compresses(route.hostname)).toBe(true)
    expect(compresses("raw.example.com")).toBe(false)
  })

  // A Traefik refuses its whole file over one setting it doesn't know, which
  // would take every site on the machine down.
  it.each(["traefik:v3.1", "traefik:v2.11", "traefik:latest", "traefik:v3"])(
    "leaves compression out for %s, which may not know it",
    (image) => {
      expect(served(image, [route]).compressing).toEqual([])
    }
  )

  it("serves nothing for a Relay in Hearth mode without it", () => {
    expect(routers(false)).toEqual([])
  })
})
