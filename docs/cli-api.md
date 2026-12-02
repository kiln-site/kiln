# CLI API

The CLI talks to Hearth over `/api/cli/v2`. Version 1 (`/api/cli/v1`) still
serves today's CLI until it moves over; nothing bridges the two.

## Defined once

The API is defined in `packages/contracts/src/cli-api` with
`effect/http-api`: every endpoint's path, input and answer, and the errors
any endpoint can answer. Hearth builds its handlers from that definition
(`apps/web/src/server/cli-api`) and the CLI derives its client from it, so
neither side writes URLs, request bodies or response parsers by hand.

An answer is a schema written for the CLI: small, stable and safe to show.
It is never a page's internal shape re-exported, and a field that isn't in
the schema can't reach the CLI, so environment values, secrets, passwords,
container IDs and host paths stay out by construction.

Three middlewares wrap every endpoint:

- `CliAuthentication` reads the credential as a bearer token and gives the
  handler its caller (`cliPrincipal`).
- `CliChanges`, on every endpoint that isn't a `GET`, refuses a read-only
  credential before the handler runs.
- `CliRequests`, around both, names one span per endpoint
  (`CliApi.<group>.<endpoint>`) and turns whatever the endpoint fails with
  into one of eight typed errors (`CliUnauthenticated`, `CliForbidden`,
  `CliNotFound`, `CliConflict`, `CliInvalid`, `CliRateLimited`,
  `CliRelayUnavailable`, `CliUnexpected`), each carrying the request's ID.
  Anything that isn't one of Hearth's refusals is reported as an error and
  answered as `CliUnexpected`, never with its own text.

The API runs on Hearth's one runtime: `handleCliApiRequest` answers each
request with the runtime's own services (`appRequestContext`), in the trace
of the request that carries it.

## Adapters, not a second implementation

A handler authenticates nothing, checks no permission, asks no Relay and
takes no lane of its own. It resolves the instance by its ID alone, calls the
read or operation Hearth's pages use for the caller, and shapes the answer.
When a page's read is bound to the browser session, its core takes the
person instead, and the server function resolves the session and passes it.
A failure becomes a typed error through one mapping (`refusals`). An
instance the caller may not read is not found, as one that doesn't exist.

## Adding an endpoint

1. Add it to its group in `packages/contracts/src/cli-api/api.ts`, with an
   answer schema in `schemas.ts`. Mark it `.middleware(CliChanges)` unless
   it is a `GET`.
2. Handle it in `apps/web/src/server/cli-api/handlers.server.ts` with
   `handlers.handle(...)`, calling the page's read or running its operation
   (`runOperation`) for `cliPrincipal`. Ask a Relay as `relaySubject` of it.
3. `apps/web/src/server/auth-coverage.test.ts` reads the definition and
   fails unless every endpoint is authenticated, every one that changes
   something refuses read-only credentials, and every such handler runs an
   operation. An exception goes in `readOnlyCliEndpoints` or
   `cliEndpointsNotOperations` with its reason.
