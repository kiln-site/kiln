import { randomUUID } from "node:crypto"

import { CliApi, CliNotFound } from "@workspace/contracts"
import { Context, Effect, Layer, Schema } from "effect"
import {
  HttpMiddleware,
  HttpRouter,
  HttpServer,
  HttpServerError,
  HttpServerResponse,
} from "effect/http"
import { HttpApiBuilder } from "effect/http-api"

import { appRequestContext, type AppServices } from "@/effect/runtime"

import { CliApiHandlersLive } from "./handlers.server"
import { CliApiMiddlewareLive } from "./middleware.server"

const encodeNotFound = Schema.encodeSync(CliNotFound)

// A path no endpoint has is refused as the CLI decodes refusals.
const unknownPaths = HttpRouter.middleware(
  (app) =>
    Effect.catch(app, (error) =>
      error instanceof HttpServerError.HttpServerError &&
      error.reason._tag === "RouteNotFound"
        ? HttpServerResponse.json(
            encodeNotFound(
              new CliNotFound({
                message: "The CLI API has no such endpoint.",
                retryable: false,
                requestId: randomUUID(),
              })
            ),
            { status: 404 }
          ).pipe(Effect.orDie)
        : Effect.fail(error)
    ),
  { global: true }
)

// Built once, on the first request, from Hearth's runtime: the API takes
// what it needs from the runtime's services rather than making its own.
const build = (services: Context.Context<AppServices>) =>
  HttpRouter.toWebHandler(
    Layer.mergeAll(HttpApiBuilder.layer(CliApi), unknownPaths).pipe(
      Layer.provide(CliApiHandlersLive),
      Layer.provide(CliApiMiddlewareLive),
      Layer.provide(HttpServer.layerServices),
      Layer.provide(Layer.succeedContext(services))
    ),
    // Hearth already traces every request, and each endpoint has its span.
    { disableLogger: true }
  )

let api: ReturnType<typeof build> | undefined

/**
 * Answers a request to the CLI API (`/api/cli/v2`) on Hearth's runtime, in
 * the trace of the request that carries it.
 */
export async function handleCliApiRequest(request: Request): Promise<Response> {
  const services = await appRequestContext()
  api ??= build(services)
  return api.handler(
    request,
    Context.add(services, HttpMiddleware.TracerDisabledWhen, () => true)
  )
}
