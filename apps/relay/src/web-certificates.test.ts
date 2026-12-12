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
  // Whether Docker turns a restart away, or a read of Traefik's log fails,
  // and how many reads it was asked for.
  let restartFails: boolean
  let logFails: boolean
  let logReads: number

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
    logFails = false
    logReads = 0
    certificates = new WebCertificates({
      readLog: async (since, onLine) => {
        logReads += 1
        if (logFails) throw new Error("Timed out reading Traefik's log")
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

  // The Relay's own check, as its loop makes it.
  const check = () => certificates.check()

  // A check by hand, as the Relay makes it: restarting Traefik when told
  // to, and counting the restart only once Docker has made it.
  async function checkByHand(hostname = "shop.example.com") {
    const result = await certificates.check({
      hostname,
      owner: { id: "a".repeat(12), kind: "server" },
    })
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
        accountRefused: false,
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
  // Traefik refused once keeps asking with it until it starts again. A
  // restart interrupts every route on the Relay, so only someone makes it.
  it("never restarts Traefik on its own when Let's Encrypt doesn't know its account", async () => {
    answers.set("shop.example.com", "found")
    await certificates.track([route])
    await check()
    vi.setSystemTime(Date.now() + 30_000)
    accountMissing("shop.example.com", 4103721937)

    for (let passed = 0; passed < 3 * 60; passed += 1) {
      vi.setSystemTime(Date.now() + minute)
      expect((await check()).restart).toBe(false)
    }
    expect(certificates.pending()).toMatchObject([
      {
        accountRefused: true,
        error: expect.stringContaining('acct/4103721937" not found'),
        failed: true,
      },
    ])
  })

  it("restarts Traefik for a check by hand on a refused account, and starts every ask over", async () => {
    const blog = { ...route, hostname: "blog.example.com", id: "c00d4423" }
    answers.set("shop.example.com", "found")
    answers.set("blog.example.com", "found")
    await certificates.track([route, blog])
    await check()
    vi.setSystemTime(Date.now() + 30_000)
    failedOrder("blog.example.com", "unauthorized :: Invalid response")
    vi.setSystemTime(Date.now() + 2 * minute)
    await check()

    // Another failure only asks again, for every certificate Traefik lacks.
    expect(await checkByHand("blog.example.com")).toMatchObject({
      asked: true,
      restart: false,
    })
    vi.setSystemTime(Date.now() + 30_000)
    accountMissing("shop.example.com", 4103721938)
    vi.setSystemTime(Date.now() + 2 * minute)
    await check()
    expect(certificates.pending()).toMatchObject([
      { accountRefused: false, failed: true, hostname: "blog.example.com" },
      { accountRefused: true, failed: true, hostname: "shop.example.com" },
    ])

    expect(await checkByHand()).toMatchObject({ asked: true, restart: true })
    // The restarted Traefik asks again for every certificate it lacks.
    expect(certificates.pending()).toMatchObject([
      { error: null, failed: false, hostname: "blog.example.com" },
      { accountRefused: false, error: null, failed: false },
    ])
  })

  // Docker can turn a restart away, as while it's busy, and Traefik keeps
  // the refused account until one goes through.
  it("keeps the refusal when a restart fails", async () => {
    answers.set("shop.example.com", "found")
    await certificates.track([route])
    await check()
    vi.setSystemTime(Date.now() + 30_000)
    accountMissing("shop.example.com", 4103721939)
    vi.setSystemTime(Date.now() + 2 * minute)
    await check()

    restartFails = true
    expect((await checkByHand()).restart).toBe(true)
    expect(certificates.pending()).toMatchObject([
      {
        accountRefused: true,
        error: expect.stringContaining("(accountDoesNotExist)"),
        failed: true,
      },
    ])

    restartFails = false
    expect((await checkByHand()).restart).toBe(true)
    expect(certificates.pending()).toMatchObject([
      { accountRefused: false, error: null, failed: false },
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
    await check()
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
    for (let passed = 0; passed < 4; passed += 1) {
      vi.setSystemTime(Date.now() + 15_000)
      await check()
    }
    expect(certificates.pending()).toMatchObject([
      { accountRefused: true, error: expect.stringContaining("not found") },
    ])
  })

  // A read of Docker's log can time out on a busy proxy, and reading the
  // same, growing stretch again every check would keep it timing out.
  it("reads Traefik's log less and less often while it can't be read, and keeps what it missed", async () => {
    answers.set("shop.example.com", "found")
    await certificates.track([route])
    await check()
    vi.setSystemTime(Date.now() + 30_000)
    accountMissing("shop.example.com", 4103721941)
    vi.setSystemTime(Date.now() + 90_000)

    logFails = true
    for (let passed = 0; passed < 40; passed += 1) {
      vi.setSystemTime(Date.now() + 15_000)
      await check()
    }
    // Ten minutes of checks: read after 15 and 30 seconds, then 1, 2 and 5
    // minutes, not at every one.
    expect(logReads).toBeLessThanOrEqual(6)
    expect(certificates.pending()).toMatchObject([
      { error: null, failed: true },
    ])

    logFails = false
    for (let passed = 0; passed < 40; passed += 1) {
      vi.setSystemTime(Date.now() + 15_000)
      await check()
    }
    expect(certificates.pending()).toMatchObject([
      { error: expect.stringContaining('acct/4103721941" not found') },
    ])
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
    await certificates.check()
    expect(certificates.pending()).toMatchObject([
      { error: null, failed: true },
    ])
  })
})
