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
It is never a page's internal shape re-exported. Three things keep what the
CLI is shown to what its caller may see, and each does only its part:

- **Fields.** A handler projects each answer field by field, and a field
  that isn't in the schema can't reach the CLI, so environment values,
  passwords, container IDs and host paths stay out. A schema excludes
  fields; it doesn't clean what a field holds.
- **Permission.** What a field holds may depend on what the caller may do:
  a log's lines, a file's contents, why an instance stopped, why a backup's
  task failed. Those come only from the read the page uses for the same
  person, which checks what they may read first.
- **Errors.** A failure's text is never passed on as it is. One mapping
  (`cliRefusal`) answers Hearth's refusals with their words and a Relay's
  refusals with the words it wrote for people, typed by their code
  (`relayRefusals` in `@workspace/contracts`: `not_found` is
  `CliNotFound`, `invalid_input` is `CliInvalid`, `operation_refused`,
  `state_conflict` and a busy Relay are `CliConflict`). The Relay gives a
  refusal's code only to words its own code wrote for whoever asked, marked
  where they are written (`refusal` on its Brick and file errors), and
  names a Brick in them by its ID, never by a path on its disk; a parser's
  diagnostic, or a remote's or the system's own text, is its failure
  (`operation_failed`). Any other Relay failure, whose text may name its paths or
  infrastructure, is reported to telemetry and answered as the Relay's with
  a generic message and the Relay request's ID as `detail`; anything else is
  `CliUnexpected`.

Three middlewares wrap every endpoint:

- `CliAuthentication` reads the credential as a bearer token and gives the
  handler its caller (`cliPrincipal`).
- `CliChanges`, on every endpoint that isn't a `GET`, refuses a read-only
  credential before the handler runs.
- `CliRequests`, around both, names one span per endpoint
  (`CliApi.<group>.<endpoint>`) and turns whatever the endpoint fails with
  into one of eight typed errors (`CliUnauthenticated`, `CliForbidden`,
  `CliNotFound`, `CliConflict`, `CliInvalid`, `CliRateLimited`,
  `CliRelayUnavailable`, `CliUnexpected`), each carrying the request's ID,
  which is drawn for each request and is on its span as
  `kiln.cli.request_id`. Anything that isn't a refusal is reported as an
  error and answered without its own text.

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
instance the caller may not read is not found, as one that doesn't exist,
on every endpoint: `locateReadableInstance` decides it once, a tunnel and
its gateways as the Tunnels page shows them (`requireTunnelVisible`).

A followed log (`/instances/:id/logs/stream`) holds a subscription to the
Relay's console for as long as the request lasts: it belongs to the
request's scope, which closes it however the request ends. A history
(`/instances/:id/logs`) is a game server's alone, since only its Relay keeps
one; another kind's log is followed instead.

Files (`/instances/:id/files`) are a game server's and an App's. A
database has none to browse, and is refused by name: its data is reached
through its backups.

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
