import {
  deploymentEnvironment,
  otlpTarget,
  telemetryInstallationId,
} from "@workspace/telemetry"
import type { OtlpTarget } from "@workspace/telemetry"
import { Effect, Option } from "effect"
import { z } from "zod"

import { loadedKilnInstallationId } from "@/effect/installation"
import { telemetryDefaults } from "@/effect/runtime"
import { getAuthenticatedRealtimeIdentityFromHeaders } from "@/lib/auth-session"
import { keepBrowserTrace } from "@/lib/browser-trace-sampling"
import { assertRequestRateLimit } from "@/lib/request-rate-limit"
import { readLimitedText } from "@/lib/request-body"
import { startedEnvironment } from "@/lib/settings"

const maximumBodyBytes = 256 * 1024
const requestsPerMinute = 120
const upstreamTimeoutMs = 10_000

const attributesSchema = z.array(z.unknown()).max(64)
const tracesSchema = z.object({
  resourceSpans: z
    .array(
      z.object({
        scopeSpans: z
          .array(
            z
              .object({
                spans: z
                  .array(
                    z.looseObject({
                      traceId: z.string().regex(/^[0-9a-f]{32}$/iu),
                    })
                  )
                  .max(500),
              })
              .loose()
          )
          .max(16),
      })
    )
    .max(4),
})
const logsSchema = z.object({
  resourceLogs: z
    .array(
      z.object({
        scopeLogs: z
          .array(
            z
              .object({
                logRecords: z
                  .array(
                    z.looseObject({ attributes: attributesSchema.optional() })
                  )
                  .max(100),
              })
              .loose()
          )
          .max(16),
      })
    )
    .max(4),
})

/**
 * Forwards OTLP JSON from a signed-in browser to the configured backend. The
 * browser cannot name itself as another service, traces are sampled here by
 * trace ID, and the backend credentials never leave Hearth.
 */
export async function forwardBrowserTelemetry(
  request: Request,
  signal: string
): Promise<Response> {
  if (signal !== "traces" && signal !== "logs") return status(404)
  const identity = await getAuthenticatedRealtimeIdentityFromHeaders(
    request.headers
  )
  if (!identity) return status(401)
  const limited = Effect.runSync(
    Effect.try(() =>
      assertRequestRateLimit(
        `browser-telemetry:${identity.user.id}`,
        requestsPerMinute,
        60_000
      )
    ).pipe(
      Effect.as(false),
      Effect.orElseSucceed(() => true)
    )
  )
  if (limited) return status(429)

  const body = await readLimitedText(request, maximumBodyBytes)
  if (body === null) return status(413)
  const payload = Effect.runSync(
    Effect.try(() => JSON.parse(body) as unknown).pipe(
      Effect.orElseSucceed(() => undefined)
    )
  )

  const environment = startedEnvironment()
  const [target, environmentName] = await Effect.runPromise(
    Effect.all([
      otlpTarget(signal, telemetryDefaults, environment),
      deploymentEnvironment(
        import.meta.env.VITE_KILN_RELEASE_BUILD === true,
        telemetryDefaults,
        environment
      ),
    ])
  )
  const installationId = loadedKilnInstallationId()
  const resource = {
    attributes: [
      { key: "service.name", value: { stringValue: "hearth-browser" } },
      {
        key: "service.version",
        value: { stringValue: import.meta.env.VITE_KILN_VERSION },
      },
      {
        key: "deployment.environment.name",
        value: { stringValue: environmentName },
      },
      ...(installationId
        ? [
            {
              key: "kiln.installation_id",
              value: { stringValue: telemetryInstallationId(installationId) },
            },
          ]
        : []),
    ],
  }
  let forwarded: unknown
  if (signal === "traces") {
    const traces = tracesSchema.safeParse(payload)
    if (!traces.success) return status(400)
    if (Option.isNone(target)) return status(204)
    const ratio = browserTraceSampleRatio(target.value)
    const resourceSpans = traces.data.resourceSpans
      .map((entry) => ({
        resource,
        scopeSpans: entry.scopeSpans
          .map((scope) => ({
            ...scope,
            spans: scope.spans.filter((span) =>
              keepBrowserTrace(span.traceId, ratio)
            ),
          }))
          .filter((scope) => scope.spans.length > 0),
      }))
      .filter((entry) => entry.scopeSpans.length > 0)
    if (resourceSpans.length === 0) return status(204)
    forwarded = { resourceSpans }
  } else {
    const logs = logsSchema.safeParse(payload)
    if (!logs.success) return status(400)
    if (Option.isNone(target)) return status(204)
    forwarded = {
      resourceLogs: logs.data.resourceLogs.map((entry) => ({
        ...entry,
        resource,
      })),
    }
  }

  const { url, headers } = target.value
  forwarded = withoutOrigins(forwarded)
  await Effect.runPromise(
    Effect.tryPromise(() =>
      fetch(url, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify(forwarded),
        signal: AbortSignal.timeout(upstreamTimeoutMs),
      })
    ).pipe(
      Effect.flatMap((response) =>
        response.ok
          ? Effect.void
          : Effect.logWarning("OTLP backend rejected browser telemetry", {
              signal,
              status: response.status,
            })
      ),
      Effect.catch((cause) =>
        Effect.logWarning("Could not forward browser telemetry", {
          cause,
          signal,
        })
      )
    )
  )
  return status(204)
}

// Browser stack traces and network errors name the panel's own address in
// every script and request URL. The path and line stay, the origin goes.
const originPattern = /\b(?:https?|wss?):\/\/[^\s/"'()<>]+/giu

function withoutOrigins(value: unknown): unknown {
  if (typeof value === "string") return value.replace(originPattern, "")
  if (Array.isArray(value)) return value.map(withoutOrigins)
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, withoutOrigins(entry)])
    )
  }
  return value
}

/**
 * The share of browser traces Hearth forwards: the one it keeps of its own
 * (`OTEL_TRACES_SAMPLER_ARG`), so a browser action and the work it starts
 * are sampled alike.
 */
export function browserTraceSampleRatio(target: OtlpTarget): number {
  return target.sampleRatio
}

function status(code: number): Response {
  return new Response(null, { status: code })
}
