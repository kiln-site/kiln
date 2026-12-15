import { spawnSync } from "node:child_process"

import { afterEach, describe, expect, it, vi } from "vite-plus/test"

import { Route } from "~/routes/install"

import source from "../../install.sh?raw"

// Where the installer sends its stats. A fork's site must not send its
// installs' stats to kiln.site, and a copy not served by a Kiln site must
// send none.
const served = async (): Promise<string> => {
  const handlers = Route.options.server?.handlers as {
    GET: (context: { request: Request }) => Promise<Response>
  }
  const response = await handlers.GET({
    request: new Request("https://fork.example/install"),
  })
  return response.text()
}

const destination = (script: string) =>
  /^telemetry_site_url="(.*)"$/mu.exec(script)?.[1]

afterEach(() => {
  vi.unstubAllEnvs()
})

describe("GET /install", () => {
  it("sends the installer's stats to the site serving it", async () => {
    vi.stubEnv("KILN_SITE_URL", "https://fork.example/")
    expect(destination(await served())).toBe(
      "https://fork.example/api/telemetry/install"
    )
  })

  it("sends them nowhere from the repository's copy, or from a site URL that isn't http(s)", async () => {
    expect(destination(source)).toBe("")
    vi.stubEnv("KILN_SITE_URL", 'javascript:"$(id)"')
    expect(destination(await served())).toBe("")
  })

  // The rest of the site falls back to kiln.site; the installer's stats
  // must not, or a fork that doesn't set it sends kiln.site its installs.
  it("sends them nowhere when the site's URL is unset or malformed", async () => {
    vi.stubEnv("KILN_SITE_URL", undefined)
    expect(destination(await served())).toBe("")
    vi.stubEnv("KILN_SITE_URL", "")
    expect(destination(await served())).toBe("")
    vi.stubEnv("KILN_SITE_URL", "not a url")
    expect(destination(await served())).toBe("")
  })

  // The URL parser lets an http(s) host hold quotes, `$(` and backticks,
  // and the destination is pasted into the script people pipe to sh.
  it.each([
    'https://a"$(id)`id`.example/',
    "https://kiln$(touch${IFS}/tmp/x).example",
    "http://a;id;b.example:8080",
    "https://a'b.example",
    "https://$&.example",
  ])(
    "sends them nowhere, and stays valid shell, for the host in %s",
    async (site) => {
      vi.stubEnv("KILN_SITE_URL", site)
      const script = await served()
      expect(destination(script)).toBe("")
      // Some shells print the whole syntax tree with -n, exceeding Node's
      // output buffer for this script. Only the exit status matters.
      const check = spawnSync("sh", ["-n"], {
        input: script,
        stdio: ["pipe", "ignore", "pipe"],
      })
      expect(check.status).toBe(0)
    }
  )

  it("keeps a port and an IPv6 address", async () => {
    vi.stubEnv("KILN_SITE_URL", "https://Fork.Example:8443/path")
    expect(destination(await served())).toBe(
      "https://fork.example:8443/api/telemetry/install"
    )
    vi.stubEnv("KILN_SITE_URL", "http://[2001:db8::1]:3000")
    expect(destination(await served())).toBe(
      "http://[2001:db8::1]:3000/api/telemetry/install"
    )
  })
})
