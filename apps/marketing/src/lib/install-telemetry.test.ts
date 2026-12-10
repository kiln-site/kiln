import { afterEach, describe, expect, it, vi } from "vite-plus/test"

import { Route } from "~/routes/api.telemetry.install"

// Untrusted bodies from anyone on the internet, through the route kiln.site
// serves. With no OTLP endpoint configured, the event's log goes to the
// console, which stands in for the exporter here.
const post = (
  body: BodyInit | null,
  headers: Record<string, string> = {}
): Promise<Response> => {
  const handlers = Route.options.server?.handlers as {
    POST: (context: { request: Request }) => Promise<Response>
  }
  return handlers.POST({
    request: new Request("https://kiln.site/api/telemetry/install", {
      method: "POST",
      body,
      headers: { "content-type": "application/json", ...headers },
      // Node needs this for a streamed body.
      ...(body instanceof ReadableStream ? { duplex: "half" } : {}),
    }),
  })
}

const event = {
  event: "failed",
  step: "docker-install",
  run: "0123456789abcdef0123456789abcdef",
  installationId: "3b241101-e2bb-4255-8caf-4136c566a962",
  version: "0123456789ab",
  mode: "platform",
  os: "linux",
  arch: "x64",
  options: ["yes", "proxy-traefik"],
  durationMs: 4200,
}

// The annotations of each installer event logged so far.
function loggedEvents(spy: ReturnType<typeof vi.spyOn>) {
  return spy.mock.calls
    .filter((call: Array<unknown>) => call.includes("Installer event"))
    .map((call: Array<unknown>) => call.at(-1))
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe("POST /api/telemetry/install", () => {
  it("records a valid event from its fields alone, without the request's address or headers", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {})
    const response = await post(JSON.stringify(event), {
      "x-forwarded-for": "203.0.113.9",
      "user-agent": "curl/8.5.0",
    })

    expect(response.status).toBe(204)
    expect(await response.text()).toBe("")
    await vi.waitFor(() => expect(loggedEvents(log)).toHaveLength(1))
    expect(loggedEvents(log)[0]).toEqual({
      "kiln.install.event": "failed",
      "kiln.install.step": "docker-install",
      "kiln.install.run": event.run,
      "kiln.install.version": "0123456789ab",
      "kiln.install.mode": "platform",
      "kiln.install.os": "linux",
      "kiln.install.arch": "x64",
      "kiln.install.options": "yes,proxy-traefik",
      "kiln.install.duration_ms": 4200,
      "kiln.installation_id": event.installationId,
    })
    expect(JSON.stringify(log.mock.calls)).not.toContain("203.0.113.9")
    expect(JSON.stringify(log.mock.calls)).not.toContain("curl/8.5.0")
  })

  it.each([
    ["a field outside the schema", { ...event, hostname: "secret-box" }],
    ["an unknown event", { ...event, event: "hacked" }],
    ["an unknown step", { ...event, step: "rm -rf /" }],
    ["an unknown option", { ...event, options: ["proxy-traefik", "x"] }],
    ["a repeated option", { ...event, options: ["yes", "yes"] }],
    ["a run that isn't hex", { ...event, run: "Z".repeat(32) }],
    ["free text as the version", { ...event, version: "my laptop" }],
    ["an invalid installation ID", { ...event, installationId: "../etc" }],
    // KILN_INSTALLATION_ID allows these, and they may name a host or customer.
    [
      "an installation ID an operator chose",
      { ...event, installationId: "acme-prod-db1.example.com" },
    ],
    ["a negative duration", { ...event, durationMs: -1 }],
    [
      "a step event without its step",
      { ...event, event: "step", step: undefined },
    ],
    ["a missing field", { ...event, os: undefined }],
  ])("refuses %s, without recording or repeating it", async (_, body) => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {})
    const response = await post(JSON.stringify(body))

    expect(response.status).toBe(400)
    expect(await response.text()).toBe("")
    expect(loggedEvents(log)).toHaveLength(0)
  })

  it("refuses a body that isn't JSON, or isn't an object", async () => {
    for (const body of ["{", "[]", "null", "", "\u0000ÿ"]) {
      expect((await post(body)).status).toBe(400)
    }
    expect((await post(null)).status).toBe(400)
  })

  it("refuses an oversized body, whether or not it says its length", async () => {
    const padded = JSON.stringify({ ...event, padding: "x".repeat(10_000) })
    expect((await post(padded)).status).toBe(413)

    // A streamed body that never declares a length is cut off at the limit.
    const streamed = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new TextEncoder().encode("x".repeat(1024)))
      },
    })
    expect((await post(streamed)).status).toBe(413)
  })
})
