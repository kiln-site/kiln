import { Effect } from "effect"
import { afterEach, describe, expect, it, vi } from "vite-plus/test"

import { layer } from "./index.js"

// The OTLP backend is the fake: it keeps the protobuf bodies posted to it.
function fakeCollector() {
  const bodies: Array<Uint8Array> = []
  vi.stubGlobal("fetch", async (_input: unknown, init?: RequestInit) => {
    bodies.push(new Uint8Array(await new Response(init?.body).arrayBuffer()))
    return new Response(null, { status: 200 })
  })
  return bodies
}

// A resource attribute as OTLP protobuf writes it: KeyValue{key, value:
// AnyValue{string_value}}.
function stringAttribute(key: string, value: string): Uint8Array {
  const field = (tag: number, bytes: Uint8Array) =>
    Uint8Array.of(tag, bytes.length, ...bytes)
  const text = (input: string) => new TextEncoder().encode(input)
  return Uint8Array.of(
    ...field(0x0a, text(key)),
    ...field(0x12, field(0x0a, text(value)))
  )
}

function contains(body: Uint8Array, part: Uint8Array): boolean {
  return Buffer.from(body).includes(Buffer.from(part))
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("telemetry resource", () => {
  it("reports the deployment environment OTEL_RESOURCE_ATTRIBUTES names over the build's", async () => {
    const bodies = fakeCollector()

    await Effect.runPromise(
      Effect.logInfo("started").pipe(
        Effect.provide(
          layer(
            { serviceName: "hearth", releaseBuild: true },
            {
              OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector.invalid",
              OTEL_RESOURCE_ATTRIBUTES: "deployment.environment.name=baked",
            },
            {
              OTEL_RESOURCE_ATTRIBUTES:
                "service.namespace=kiln,deployment.environment.name=staging",
            }
          )
        )
      )
    )

    expect(bodies).toHaveLength(1)
    const [body] = bodies
    expect(
      contains(body!, stringAttribute("deployment.environment.name", "staging"))
    ).toBe(true)
    for (const other of ["production", "test", "baked"]) {
      expect(
        contains(body!, stringAttribute("deployment.environment.name", other))
      ).toBe(false)
    }
  })

  it("never exports an installation ID an operator chose, but keeps a generated one", async () => {
    const export_ = async (installationId: string) => {
      const bodies = fakeCollector()
      await Effect.runPromise(
        Effect.logInfo("started").pipe(
          Effect.provide(
            layer(
              { serviceName: "relay", releaseBuild: true, installationId },
              { OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector.invalid" },
              {}
            )
          )
        )
      )
      expect(bodies).toHaveLength(1)
      return Buffer.from(bodies[0]!)
    }
    const text = (value: string) => Buffer.from(value)

    const configured = await export_("acme-prod.example.com")
    expect(configured.includes(text("acme-prod.example.com"))).toBe(false)
    expect(configured.includes(text("acme-prod"))).toBe(false)
    // Still one installation: the same ID reports the same pseudonym.
    const again = await export_("acme-prod.example.com")
    const pseudonym = /sha256:[0-9a-f]{32}/u.exec(configured.toString("latin1"))
    expect(pseudonym).not.toBeNull()
    expect(again.includes(text(pseudonym![0]))).toBe(true)

    const generated = "9b2f6c1e-4d7a-4f3b-8a21-5c6d7e8f9a0b"
    expect((await export_(generated)).includes(text(generated))).toBe(true)
  })
})
