import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { parseYaml, type RelayProxySettings } from "@workspace/contracts"
import { Result } from "effect"
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test"

import type { RelayConfig } from "./config.js"
import type { RelayStoredWebRoute } from "./effect/state.js"
import { testRelayConfig } from "./test/fixtures.js"
import { traefikDynamicConfiguration } from "./traefik.js"
import {
  nameResolver,
  WebCertificates,
  webCertificateStorePath,
  type NameAnswer,
} from "./web-certificates.js"

const settings: RelayProxySettings = {
  acmeEmail: null,
  mode: "traefik",
  traefikImage: "traefik:v3.7.13",
}

const route: RelayStoredWebRoute = {
  hostname: "shop.example.com",
  httpsRedirect: true,
  id: "b00d4423",
  instanceId: "a".repeat(12),
  name: "Shop",
  path: null,
  redirect: null,
  stripPrefix: false,
  targetPort: 8080,
  www: "none",
}

const routerName = "kiln-route-b00d4423"
const minute = 60_000

describe("bundled Traefik certificates", () => {
  let directory: string
  let config: RelayConfig
  let answers: Map<string, NameAnswer>
  let certificates: WebCertificates

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    directory = await mkdtemp(join(tmpdir(), "kiln-certificates-"))
    config = testRelayConfig(directory, { KILN_RELAY_PROXY: "traefik" })
    // Traefik's store, as the Relay creates it before Traefik first starts.
    await mkdir(dirname(webCertificateStorePath(config)), { recursive: true })
    await writeFile(webCertificateStorePath(config), "")
    answers = new Map()
    certificates = new WebCertificates({
      resolve: async (hostname) => answers.get(hostname) ?? "missing",
      storePath: webCertificateStorePath(config),
    })
  })

  afterEach(async () => {
    vi.useRealTimers()
    await rm(directory, { force: true, recursive: true })
  })

  // What Traefik reads.
  function traefik(routes: ReadonlyArray<RelayStoredWebRoute> = [route]) {
    return traefikDynamicConfiguration(
      config,
      routes,
      settings,
      certificates.gate()
    )
  }

  // The HTTPS router's TLS settings for the route.
  function routerTls(routes: ReadonlyArray<RelayStoredWebRoute> = [route]) {
    const configuration = Result.getOrThrow(parseYaml(traefik(routes))) as {
      http: { routers: Record<string, { tls?: unknown }> }
    }
    return configuration.http.routers[routerName]?.tls
  }

  async function issue(...hostnames: Array<string>) {
    await writeFile(
      webCertificateStorePath(config),
      JSON.stringify({
        kiln: {
          Account: null,
          Certificates: hostnames.map((main) => ({
            certificate: "",
            domain: { main },
            key: "",
            Store: "default",
          })),
        },
      })
    )
  }

  it("asks for a new hostname's certificate only once its name resolves", async () => {
    await certificates.track([route])
    // Before its record exists, Traefik serves its default certificate and
    // doesn't ask Let's Encrypt, which would answer NXDOMAIN.
    expect(routerTls()).toEqual({})
    await certificates.check()
    expect(routerTls()).toEqual({})
    expect(certificates.pending()).toEqual([
      {
        failed: true,
        hostname: "shop.example.com",
        owner: { id: "a".repeat(12), kind: "server" },
        waitingFor: "dns",
      },
    ])

    answers.set("shop.example.com", "found")
    vi.setSystemTime(Date.now() + 15_000)
    await certificates.check()
    expect(routerTls()).toEqual({ certResolver: "kiln" })
    expect(certificates.pending()).toMatchObject([
      { failed: false, waitingFor: "certificate" },
    ])

    await issue("shop.example.com")
    await certificates.check()
    expect(certificates.pending()).toEqual([])
    expect(routerTls()).toEqual({ certResolver: "kiln" })
  })

  async function setDns(
    records: Partial<Record<"A" | "AAAA" | "CNAME", Array<string> | Error>>
  ) {
    const resolve = nameResolver({
      nameservers: async () => ["ns.example.com"],
      addresses: async () => ["192.0.2.53"],
      records: async (_, __, type) => {
        const answer = records[type]
        if (answer instanceof Error) throw answer
        return answer ?? []
      },
    })
    answers.set(route.hostname, await resolve(route.hostname))
  }

  async function advance(minutes: number) {
    vi.setSystemTime(Date.now() + minutes * minute)
    const lookups = await certificates.lookUp()
    if (!lookups.due) return
    const result = await certificates.apply(lookups)
    if (result.rewrite) certificates.wrote(certificates.gate())
  }

  it("asks again when a staged route's DNS changes after the move retries ran out", async () => {
    await setDns({ A: ["192.0.2.1"] })
    certificates.hold([route.hostname])
    await certificates.track([route])
    certificates.release([route.hostname])
    for (let passed = 0; passed < 30; passed++) await advance(1)
    expect(certificates.pending()).toMatchObject([{ failed: true }])
    const before = traefik()

    await setDns({ A: ["192.0.2.3"] })
    await advance(5)
    expect(traefik()).toBe(before)
    await advance(2)
    expect(traefik()).not.toBe(before)
    expect(certificates.pending()).toMatchObject([
      { failed: false, waitingFor: "certificate" },
    ])
    await issue(route.hostname)
    await advance(1)
    expect(certificates.pending()).toEqual([])
  })

  it("retries separately for two stable DNS updates, ignoring reorder and transient answers", async () => {
    const A = ["192.0.2.1", "192.0.2.2"]
    await setDns({ A, AAAA: ["2001:db8::1"] })
    await certificates.track([route])
    await advance(0)
    const first = traefik()
    await setDns({ A: [...A].reverse(), AAAA: ["2001:db8::1"] })
    await advance(5)
    await advance(5)
    await setDns({ A, AAAA: ["2001:db8::2"] })
    await advance(5)
    await setDns({ A, AAAA: ["2001:db8::1"] })
    await advance(5)
    expect(traefik()).toBe(first)

    await setDns({ A, AAAA: ["2001:db8::3"] })
    await advance(5)
    await advance(5)
    const retried = traefik()
    expect(retried).not.toBe(first)
    // No further retry for the same answer. A later correction to IPv4
    // after the IPv6 cutover gets its own confirmation and retry.
    await advance(5)
    await advance(5)
    expect(traefik()).toBe(retried)
    await setDns({ A: ["192.0.2.4"], AAAA: ["2001:db8::3"] })
    await advance(5)
    expect(traefik()).toBe(retried)
    await advance(2)
    const corrected = traefik()
    expect(corrected).not.toBe(retried)
    // A rotating answer must not keep spending the Relay's hourly budget.
    await setDns({ A: ["192.0.2.5"] })
    await advance(60)
    await advance(5)
    expect(traefik()).toBe(corrected)
  })

  it("ignores partial and missing answers and stops watching after a day", async () => {
    await setDns({ A: ["192.0.2.1"] })
    await certificates.track([route])
    await advance(0)
    const first = traefik()
    await setDns({ A: ["192.0.2.2"], AAAA: new Error("DNS timeout") })
    await advance(5)
    await advance(5)
    await setDns({})
    await advance(5)
    expect(traefik()).toBe(first)
    await setDns({ CNAME: ["target.example.com"] })
    await advance(24 * 60)
    await advance(5)
    expect(traefik()).toBe(first)
  })

  it("defers a DNS retry when manual checks of another name used the Relay's budget", async () => {
    await setDns({ A: ["192.0.2.1"] })
    const other = { ...route, hostname: "blog.example.com", id: "c00d4423" }
    answers.set(other.hostname, "found")
    await certificates.track([route, other])
    await advance(0)
    for (let i = 0; i < 4; i++) {
      await certificates.check({
        hostname: other.hostname,
        owner: { id: other.instanceId, kind: "server" },
      })
    }
    const before = traefik([route, other])
    await setDns({ A: ["192.0.2.3"] })
    await advance(5)
    await advance(2)
    expect(traefik([route, other])).toBe(before)
    await advance(60)
    expect(traefik([route, other])).not.toBe(before)
  })

  it("drops a DNS retry if the certificate arrives before the routes lane is acquired", async () => {
    await setDns({ A: ["192.0.2.1"] })
    await certificates.track([route])
    await advance(0)
    await setDns({ A: ["192.0.2.3"] })
    await advance(5)
    vi.setSystemTime(Date.now() + 2 * minute)
    const lookup = await certificates.lookUp()
    await issue(route.hostname)
    expect((await certificates.apply(lookup)).rewrite).toBe(false)
    expect(certificates.pending()).toEqual([])
  })

  it("ignores a late lookup when a route is removed and the name reused", async () => {
    await setDns({ A: ["192.0.2.1"] })
    await certificates.track([route])
    await advance(0)
    await setDns({ A: ["192.0.2.3"] })
    await advance(5)
    vi.setSystemTime(Date.now() + 2 * minute)
    const lookup = await certificates.lookUp()
    await certificates.track([])
    await certificates.track([{ ...route, instanceId: "b".repeat(12) }])
    await certificates.apply(lookup)
    expect(routerTls()).toEqual({})
  })

  // A name being moved here resolves to where it's moved from, and Let's
  // Encrypt would check that. Traefik asks once, and not again when it fails,
  // as it does while the changed record is still on its way round.
  it("asks for a moved hostname's certificate once it points here, and again while it's missing", async () => {
    answers.set("shop.example.com", "found")
    certificates.hold(["shop.example.com"])
    await certificates.track([route])
    await certificates.check()
    expect(routerTls()).toEqual({})

    certificates.release(["shop.example.com"])
    await certificates.check()
    expect(routerTls()).toEqual({})
    vi.setSystemTime(Date.now() + 15_000)
    await certificates.check()
    expect(routerTls()).toEqual({ certResolver: "kiln" })

    // Never issued, it's asked for a few more times, then left to someone.
    const configurations = new Set([traefik()])
    for (let passed = 0; passed < 30; passed += 1) {
      vi.setSystemTime(Date.now() + minute)
      await certificates.check()
      configurations.add(traefik())
    }
    expect(configurations.size).toBe(4)
  })
})
