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
})
