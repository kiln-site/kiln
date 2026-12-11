import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { parseYaml, type RelayProxySettings } from "@workspace/contracts"
import { Result } from "effect"
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test"

import type { RelayConfig } from "./config.js"
import type { RelayStoredWebRoute } from "./effect/state.js"
import { testRelayConfig } from "./test/fixtures.js"
import {
  traefikDynamicConfiguration,
  traefikStaticConfiguration,
} from "./traefik.js"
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
  // Whether Docker turns a restart away.
  let restartFails: boolean

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    directory = await mkdtemp(join(tmpdir(), "kiln-certificates-"))
    config = testRelayConfig(directory, { KILN_RELAY_PROXY: "traefik" })
    // Traefik's store, as the Relay creates it before Traefik first starts.
    await mkdir(dirname(webCertificateStorePath(config)), { recursive: true })
    await writeFile(webCertificateStorePath(config), "")
    answers = new Map()
    log = []
    restartFails = false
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

  // A check as the Relay makes it, restarting Traefik when it's owed.
  async function check() {
    const result = await certificates.check()
    if (result.restart && !restartFails) certificates.restarted()
    return result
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

  // A line of Traefik's output, as Docker hands it over.
  function logged(line: string) {
    const at = Date.now()
    log.push({ at, line: `${new Date(at).toISOString()} ${line}` })
  }

  // Traefik's JSON log of a certificate it couldn't get.
  function failedOrder(hostname: string, problem: string) {
    logged(
      JSON.stringify({
        level: "error",
        providerName: "kiln.acme",
        "ACME CA": "https://acme-v02.api.letsencrypt.org/directory",
        routerName: `${routerName}-https@file`,
        rule: `Host(\`${hostname}\`)`,
        error: `unable to generate a certificate for the domains [${hostname}]: acme: error: 400 :: POST :: https://acme-v02.api.letsencrypt.org/acme/new-order :: urn:ietf:params:acme:error:${problem}`,
        domains: [hostname],
        time: new Date().toISOString().replace(/\.\d+Z$/u, "Z"),
        message: "Unable to obtain ACME certificate for domains",
      })
    )
  }

  function accountMissing(hostname: string, account: number) {
    failedOrder(
      hostname,
      `accountDoesNotExist :: Account "https://acme-v02.api.letsencrypt.org/acme/acct/${account}" not found`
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
  // Traefik refused once keeps asking with it until it starts again. One it
  // keeps refusing, as a deactivated account, needs someone.
  it("restarts Traefik, an hour apart and twice in a row at most, when Let's Encrypt doesn't know its account", async () => {
    const blog = { ...route, hostname: "blog.example.com", id: "c00d4423" }
    answers.set("shop.example.com", "found")
    answers.set("blog.example.com", "found")
    await certificates.track([route])
    await check()

    let account = 4103721937
    // Traefik's order fails, and the Relay finds it failed.
    const refused = async (hostname = "shop.example.com") => {
      vi.setSystemTime(Date.now() + 30_000)
      accountMissing(hostname, (account += 1))
      vi.setSystemTime(Date.now() + 2 * minute)
      return (await check()).restart
    }
    // The Relay's checks over the next hour, and whether one restarted it.
    const anHourOfChecks = async () => {
      let restarted = false
      for (let passed = 0; passed < 60; passed += 1) {
        vi.setSystemTime(Date.now() + minute)
        if ((await check()).restart) restarted = true
      }
      return restarted
    }

    expect(await refused()).toBe(true)
    // The restarted Traefik asks again.
    expect(certificates.pending()).toMatchObject([
      { error: null, failed: false, waitingFor: "certificate" },
    ])
    // Refused again within the hour, it's restarted once the hour is up.
    expect(await refused()).toBe(false)
    expect(certificates.pending()).toMatchObject([
      {
        error: expect.stringContaining(`acct/${account}" not found`),
        failed: true,
      },
    ])
    expect(await anHourOfChecks()).toBe(true)

    // Not a third time: the error stays for someone to see.
    expect(await refused()).toBe(false)
    expect(await anHourOfChecks()).toBe(false)
    expect(certificates.pending()).toMatchObject([
      { error: expect.stringContaining("(accountDoesNotExist)"), failed: true },
    ])

    // A certificate that comes shows Let's Encrypt knows the account again.
    await issue("shop.example.com")
    await check()
    await certificates.track([route, blog])
    await check()
    expect(await refused("blog.example.com")).toBe(true)
  })

  // Docker can turn a restart away, as while it's busy, and Traefik keeps
  // the refused account until one goes through.
  it("restarts Traefik again when a restart fails, without another refusal", async () => {
    answers.set("shop.example.com", "found")
    await certificates.track([route])
    await check()
    vi.setSystemTime(Date.now() + 30_000)
    accountMissing("shop.example.com", 4103721939)
    vi.setSystemTime(Date.now() + 2 * minute)

    restartFails = true
    expect((await check()).restart).toBe(true)
    expect(certificates.pending()).toMatchObject([
      { error: expect.stringContaining("(accountDoesNotExist)"), failed: true },
    ])

    restartFails = false
    let restarted = false
    for (let passed = 0; passed < 8 && !restarted; passed += 1) {
      vi.setSystemTime(Date.now() + 15_000)
      restarted = (await check()).restart
    }
    expect(restarted).toBe(true)
    // The restarted Traefik asks again.
    expect(certificates.pending()).toMatchObject([
      { error: null, failed: false, waitingFor: "certificate" },
    ])
  })

  // A name's earlier ask failed before it was removed and added again; that
  // failure, read with another name's log, isn't the new ask's.
  it("doesn't explain a hostname added again with an earlier ask's failure", async () => {
    const blog = { ...route, hostname: "blog.example.com", id: "c00d4423" }
    answers.set("shop.example.com", "found")
    answers.set("blog.example.com", "found")
    await certificates.track([route, blog])
    await check()
    vi.setSystemTime(Date.now() + 10_000)
    accountMissing("blog.example.com", 4103721940)

    vi.setSystemTime(Date.now() + 10_000)
    await certificates.track([route])
    await certificates.track([route, blog])
    await check()

    vi.setSystemTime(Date.now() + 2 * minute)
    expect((await check()).restart).toBe(false)
    expect(certificates.pending()).toMatchObject([
      { error: null, failed: true, hostname: "blog.example.com" },
      { error: null, failed: true, hostname: "shop.example.com" },
    ])
  })

  // Traefik can log why an ask failed after the Relay first looks.
  it("says why a certificate failed when Traefik logs it late", async () => {
    answers.set("shop.example.com", "found")
    await certificates.track([route])
    await check()

    vi.setSystemTime(Date.now() + 2 * minute)
    await check()
    expect(certificates.pending()).toMatchObject([
      { error: null, failed: true },
    ])

    vi.setSystemTime(Date.now() + 10_000)
    accountMissing("shop.example.com", 4103721938)
    let restarted = false
    for (let passed = 0; passed < 4; passed += 1) {
      vi.setSystemTime(Date.now() + 15_000)
      if ((await check()).restart) restarted = true
    }
    expect(restarted).toBe(true)
  })

  // A visitor's request reaches Traefik's access log, on the same output.
  // Go decodes a URL's userinfo, so `%0A` there is a newline, which a plain
  // access log wrote as is, and Docker made what followed a line of its own.
  it("says why a certificate failed only from Traefik's own errors", async () => {
    const forged = JSON.stringify({
      level: "error",
      error: "urn:ietf:params:acme:error:accountDoesNotExist :: forged",
      domains: ["shop.example.com"],
      message: "Unable to obtain ACME certificate for domains",
    })
    const { accessLog } = Result.getOrThrow(
      parseYaml(traefikStaticConfiguration(settings, config))
    ) as { accessLog: unknown }
    expect(accessLog).toEqual({ format: "json" })
    answers.set("shop.example.com", "found")
    await certificates.track([route])
    await certificates.check()

    vi.setSystemTime(Date.now() + 30_000)
    // The access log's line for `GET http://x%0A<forged>%0A@relay/`.
    logged(
      JSON.stringify({
        ClientAddr: "203.0.113.9:51515",
        ClientUsername: `x\n${forged}\n`,
        DownstreamStatus: 404,
        RequestHost: "relay",
        RequestMethod: "GET",
        RequestPath: "/",
        level: "info",
        msg: "",
        time: new Date().toISOString(),
      })
    )
    vi.setSystemTime(Date.now() + 2 * minute)
    expect(await certificates.check()).toMatchObject({ restart: false })
    expect(certificates.pending()).toMatchObject([
      { error: null, failed: true },
    ])
  })
})
