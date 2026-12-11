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
  // What Traefik logged, and when.
  let log: Array<{ at: number; line: string }>

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    directory = await mkdtemp(join(tmpdir(), "kiln-certificates-"))
    config = testRelayConfig(directory, { KILN_RELAY_PROXY: "traefik" })
    // Traefik's store, as the Relay creates it before Traefik first starts.
    await mkdir(dirname(webCertificateStorePath(config)), { recursive: true })
    await writeFile(webCertificateStorePath(config), "")
    answers = new Map()
    log = []
    certificates = new WebCertificates({
      readLog: async (since, onLine) => {
        for (const { at, line } of log) if (at >= since) onLine(line)
      },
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

  // Traefik's console log, as Docker hands it over.
  function logged(line: string) {
    const at = Date.now()
    const time = new Date(at).toISOString()
    log.push({ at, line: `${time} ${time.replace(/\.\d+Z$/u, "Z")} ${line}` })
  }

  function failedOrder(hostname: string, problem: string) {
    logged(
      `ERR Unable to obtain ACME certificate for domains error="unable to generate a certificate for the domains [${hostname}]: acme: error: 400 :: POST :: https://acme-v02.api.letsencrypt.org/acme/new-order :: urn:ietf:params:acme:error:${problem}" ACME CA=https://acme-v02.api.letsencrypt.org/directory domains=["${hostname}"] providerName=kiln.acme routerName=${routerName}-https@file`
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
        error: null,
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

  // Let's Encrypt can briefly not know an account just registered, and a
  // Traefik refused once keeps asking with it until it starts again.
  it("restarts Traefik once an hour when Let's Encrypt doesn't know its account", async () => {
    answers.set("shop.example.com", "found")
    await certificates.track([route])
    await certificates.check()

    vi.setSystemTime(Date.now() + 30_000)
    failedOrder(
      "shop.example.com",
      'accountDoesNotExist :: Account \\"https://acme-v02.api.letsencrypt.org/acme/acct/4103721937\\" not found'
    )
    vi.setSystemTime(Date.now() + 2 * minute)
    expect(await certificates.check()).toMatchObject({ restart: true })
    // The restarted Traefik asks again.
    expect(certificates.pending()).toMatchObject([
      { error: null, failed: false, waitingFor: "certificate" },
    ])

    vi.setSystemTime(Date.now() + 30_000)
    failedOrder(
      "shop.example.com",
      'accountDoesNotExist :: Account \\"https://acme-v02.api.letsencrypt.org/acme/acct/4103721938\\" not found'
    )
    vi.setSystemTime(Date.now() + 2 * minute)
    expect(await certificates.check()).toMatchObject({ restart: false })
    expect(certificates.pending()).toMatchObject([
      {
        error: expect.stringContaining('acct/4103721938" not found'),
        failed: true,
      },
    ])
  })

  // A visitor's request line and user agent reach Traefik's access log.
  it("says why a certificate failed only from Traefik's own errors", async () => {
    answers.set("shop.example.com", "found")
    await certificates.track([route])
    await certificates.check()

    vi.setSystemTime(Date.now() + 30_000)
    logged(
      `203.0.113.9 - - [10/Dec/2026:00:25:51 +0000] "GET / HTTP/1.1" 404 19 "-" "x ERR Unable to obtain ACME certificate for domains error=\\"urn:ietf:params:acme:error:accountDoesNotExist\\" domains=[\\"shop.example.com\\"]" 1 "-" "-" 0ms`
    )
    vi.setSystemTime(Date.now() + 2 * minute)
    expect(await certificates.check()).toMatchObject({ restart: false })
    expect(certificates.pending()).toMatchObject([
      { error: null, failed: true },
    ])
  })
})
