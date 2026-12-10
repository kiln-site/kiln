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
})
