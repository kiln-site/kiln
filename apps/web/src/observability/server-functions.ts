import { AsyncLocalStorage } from "node:async_hooks"

import { setResponseHeader } from "@tanstack/react-start/server"
import { Effect, Metric, type Tracer } from "effect"

import { traceAppPromise } from "@/effect/runtime"
import { ensuringPromise } from "@/effect/promise"

import { serverFunctionName } from "./request-span"

/**
 * Server function calls by name, so the functions a browser polls can be
 * told apart: `GET /_serverFn/:id` names none, as TanStack resolves the
 * function only after request middleware runs.
 */
const requests = Metric.counter("hearth.server_function.requests", {
  description:
    "Server function calls, by kiln.server_function and server_function.caller",
  attributes: { unit: "{call}" },
  incremental: true,
})
const duration = Metric.histogram("hearth.server_function.duration", {
  description:
    "Time a server function took, by kiln.server_function and server_function.caller",
  attributes: { unit: "s" },
  boundaries: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60],
})

interface ServerFunctionRequest {
  readonly span: Tracer.Span
  named: boolean
}

const serverFunctionRequest = new AsyncLocalStorage<ServerFunctionRequest>()

/** Handles a `/_serverFn/` request, so the function it calls names its span. */
export function serveServerFunctionRequest<A>(
  span: Tracer.Span,
  handle: () => Promise<A>
): Promise<A> {
  return serverFunctionRequest.run({ span, named: false }, handle)
}

/**
 * Counts and times a server function by name. The first one a browser's
 * request calls also names that request's span; ones called from the server,
 * as a page's loader or another function does, are counted as the server's.
 */
export function measureServerFunction<A>(
  serverFn: { readonly filename: string; readonly name: string },
  call: () => Promise<A>
): Promise<A> {
  const name = serverFunctionName(serverFn)
  const request = serverFunctionRequest.getStore()
  const caller = request && !request.named ? "browser" : "server"
  if (request && !request.named) {
    request.named = true
    request.span.attribute("kiln.server_function", name)
  }
  const startedAt = performance.now()
  // Browser calls already have a named request span. During SSR the
  // document is the request, so give each parallel read its own child.
  const run =
    caller === "browser"
      ? call
      : () =>
          traceAppPromise("Hearth.serverFunction", call, {
            "kiln.server_function": name,
          })
  return ensuringPromise(run, () => {
    const elapsedMs = performance.now() - startedAt
    if (caller === "browser") {
      setResponseHeader(
        "Server-Timing",
        `kiln-fn;dur=${elapsedMs.toFixed(1)};desc="${name}"`
      )
    }
    const attributes = {
      "kiln.server_function": name,
      "server_function.caller": caller,
    }
    Effect.runSync(
      Effect.andThen(
        Metric.update(Metric.withAttributes(requests, attributes), 1),
        Metric.update(
          Metric.withAttributes(duration, attributes),
          elapsedMs / 1000
        )
      )
    )
  })
}
