import {
  CliApi,
  CliAuthentication,
  cliErrorResponseSchema,
} from "@workspace/contracts"
import {
  Context,
  Duration,
  Effect,
  Layer,
  Option,
  Schema,
  Stream,
} from "effect"
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  type HttpClientResponse,
} from "effect/http"
import { HttpApiClient, HttpApiMiddleware } from "effect/http-api"
import type { z } from "zod"

import { resolveSessionEffect, type KilnSession } from "./config.js"
import { cliVersion } from "./distribution.js"
import {
  answerNotUnderstood,
  commandError,
  exitCodes,
  RequestTimedOut,
  toCommandError,
} from "./errors.js"
import { Profile, Token, Url } from "./globals.js"
import { noteHearthVersion } from "./hearth-version.js"
import { answering, streaming, type Answer } from "./output.js"

/**
 * How long Hearth may take to start answering a request. A command whose
 * request runs longer, such as one that waits on a Relay, provides more.
 */
export const RequestTimeout = Context.Reference<Duration.Duration>(
  "kiln-cli/api/RequestTimeout",
  { defaultValue: () => Duration.seconds(30) }
)

// Bun's own fetch option: false keeps a connection however long it idles.
interface BunRequestInit extends RequestInit {
  readonly timeout?: false
}

/**
 * Whether Hearth answers the request only once its work is done, as an
 * import does, which can outlast the five minutes Bun's fetch keeps an idle
 * connection: its `RequestTimeout` alone bounds the wait. Never for a
 * download, whose stalled body that limit ends.
 */
export const AnswersWhenDone = Context.Reference<boolean>(
  "kiln-cli/api/AnswersWhenDone",
  { defaultValue: () => false }
)

// Every request the CLI sends Hearth: who is asking, how long it waits, and
// that it goes to Hearth alone. A redirect is never followed: fetch would
// send the body again to wherever it points, and a deletion's carries the
// account password.
const hearthClient = (client: HttpClient.HttpClient) =>
  client.pipe(
    HttpClient.mapRequest(
      HttpClientRequest.setHeader("User-Agent", `kiln-cli/${cliVersion}`)
    ),
    HttpClient.transform((response, request) =>
      RequestTimeout.use((timeout) =>
        response.pipe(
          Effect.provideServiceEffect(
            FetchHttpClient.RequestInit,
            AnswersWhenDone.use((whenDone) =>
              Effect.succeed<BunRequestInit>({
                redirect: "manual",
                ...(whenDone ? { timeout: false } : {}),
              })
            )
          ),
          Effect.timeoutOrElse({
            duration: timeout,
            orElse: () =>
              Effect.fail(
                new HttpClientError.HttpClientError({
                  reason: new HttpClientError.TransportError({
                    request,
                    cause: new RequestTimedOut({ timeout }),
                  }),
                })
              ),
          }),
          Effect.tap((answered) => noteHearthVersion(answered.headers)),
          Effect.filterOrFail(
            (answered) => answered.status < 300 || answered.status >= 400,
            (answered) =>
              new HttpClientError.HttpClientError({
                reason: new HttpClientError.StatusCodeError({
                  request,
                  response: answered,
                }),
              })
          )
        )
      )
    )
  )

const present = <K extends string>(key: K, value: Option.Option<string>) =>
  Option.match(value, {
    onNone: () => ({}),
    onSome: (some) => ({ [key]: some }) as { [_ in K]: string },
  })

/** The profile, Hearth and token the command line names, where it does. */
export const selected = Effect.gen(function* () {
  return {
    ...present("profile", yield* Profile),
    ...present("token", yield* Token),
    ...present("url", yield* Url),
  }
})

/**
 * How long a request that waits on a Relay may take: creating a game server,
 * changing its startup, a backup, a deletion. Hearth gives up on most before
 * this; a deletion goes on in the background after it.
 */
export const longRequest = Duration.minutes(11)

// The generated client fails with a schema error both when the request
// doesn't encode, before anything is sent, and when the answer doesn't
// decode. Only the answer's decoding, a stream's included, passes through
// `transformResponse`, so an answer's is told apart here.
const unreadable = (error: unknown) =>
  error instanceof Schema.SchemaError ? answerNotUnderstood() : error

const markUnreadable = (decoded: Effect.Effect<unknown, unknown, unknown>) =>
  decoded.pipe(
    Effect.mapError(unreadable),
    Effect.map((value) =>
      Stream.isStream(value) ? Stream.mapError(value, unreadable) : value
    )
  )

/** The CLI API's client for one Hearth and credential. */
export const hearthApi = (session: KilnSession) =>
  HttpApiClient.make(CliApi, {
    baseUrl: session.url,
    transformClient: hearthClient,
    transformResponse: markUnreadable,
  }).pipe(
    Effect.provide(
      HttpApiMiddleware.layerClient(CliAuthentication, ({ next, request }) =>
        next(HttpClientRequest.bearerToken(request, session.token))
      )
    )
  )

/**
 * The CLI API (`/api/cli/v2`), its client derived from the definition in
 * contracts, for the Hearth and credential the command line selects: `--url`,
 * `--token` and `--profile`, then `KILN_URL` and `KILN_TOKEN`, then the saved
 * profile.
 */
export class Hearth extends Context.Service<
  Hearth,
  {
    readonly api: HttpApiClient.ForApi<typeof CliApi>
    readonly session: KilnSession
  }
>()("kiln-cli/api/Hearth") {
  static readonly layer = Layer.effect(
    Hearth,
    Effect.gen(function* () {
      const session = yield* resolveSessionEffect(yield* selected)
      return { api: yield* hearthApi(session), session }
    })
  )
}

/**
 * One of Hearth's endpoints outside the CLI API, such as signing in, which
 * answer a refusal as `cliErrorResponseSchema` describes.
 */
export const requestOutsideApi = Effect.fn("Hearth.requestOutsideApi")(
  function* <A>(
    request: HttpClientRequest.HttpClientRequest,
    schema: z.ZodType<A>
  ) {
    const client = hearthClient(yield* HttpClient.HttpClient)
    const response = yield* client
      .execute(HttpClientRequest.acceptJson(request))
      .pipe(Effect.mapError(toCommandError))
    const body = yield* response.json.pipe(
      Effect.catch(() => Effect.succeed(undefined))
    )
    if (response.status >= 200 && response.status < 300) {
      const parsed = schema.safeParse(body)
      if (parsed.success) return parsed.data
      // The parser's issues quote the answer; they aren't shown.
      return yield* commandError({
        code: "invalid_response",
        message: "Hearth returned a response the CLI does not understand.",
      })
    }
    return yield* refusal(response, body)
  }
)

function refusal(
  response: HttpClientResponse.HttpClientResponse,
  body: unknown
) {
  const parsed = cliErrorResponseSchema.safeParse(body)
  const exitCode =
    response.status === 401
      ? exitCodes.unauthenticated
      : response.status === 403
        ? exitCodes.forbidden
        : exitCodes.failure
  if (!parsed.success) {
    return toCommandError(
      new HttpClientError.HttpClientError({
        reason: new HttpClientError.StatusCodeError({
          request: response.request,
          response,
        }),
      })
    )
  }
  const { error } = parsed.data
  return commandError({
    code: error.code,
    exitCode,
    message: error.message,
    retryable: error.retryable,
  })
}

/** A command's handler that asks the CLI API, printing what `run` answers. */
export const asking = <Input, E, R>(
  run: (input: Input) => Effect.Effect<Answer, E, R>
) => answering((input: Input) => run(input).pipe(Effect.provide(Hearth.layer)))

/** The same, for an answer that streams. */
export const askingStream = <Input, E, R>(
  run: (input: Input) => Stream.Stream<Answer, E, R>
) => streaming((input: Input) => run(input).pipe(Stream.provide(Hearth.layer)))
