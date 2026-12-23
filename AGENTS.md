# Kiln agents

Kiln is a self-hosted platform for managing apps, databases, and game servers.
Favor simple operation and existing patterns.

Performance/Speed and UX is always the most important thing to keep in mind for every change you do.
Avoid unnecessary React renders and paints outside the changed component.

## Naming

Users see different names than the code uses. Keep the code names; don't
rename identifiers, routes, or wire formats to match the copy.
User-facing name, then what the code calls it:

- **Game Server**: `server` in Hearth's web UI (`/infra/servers`,
  `/server/$serverId`, the picker kind `"server"`), and `instance` in the Relay
  protocol, contracts, permissions (`instance.*`), and storage. CLI commands
  keep `server` (`kiln servers list`, `kiln server info`).
  Both spellings and the conversion between them are defined once, in
  `packages/contracts/src/instance-kind.ts`: take a kind's type from there
  and convert with `scopeType` or `instanceKind`, never by comparing strings.
- **App**: `app`. **Database**: `database`.
- **Relay**: `relay`, the host node that runs the containers.
- **Tunnel**: `tunnel` (`kiln_tunnel`), one instance. Hearth calls its
  part on one Relay a **gateway** (`gateway`, `kiln_tunnel_gateway`); the
  Relay still calls a gateway a `tunnel`, in its `tunnel.*` requests, the
  shared requests' `kind: "tunnel"`, and its labels, folders and state,
  where `tailnetId` names its tunnel.
- **Hearth**: the web panel (`apps/web`).

- Write "game server" in user-facing copy wherever a server sits beside Apps,
  Databases, or Relays, or could be confused with a host: navigation, titles,
  pickers, filters, kind labels, activity, and empty states. Inside one game
  server's own pages, plain "server" is fine ("Server is running").
- Never call a Relay or its host a "server" in copy; say "Relay" or "node".
- "Instance" in copy means any managed resource (game server, database, app),
  as in "All instances".
- Every instance, Relays included, has one 12-character ID, reserved in
  Hearth's instance directory and never shortened. A Relay's fingerprint only
  authenticates it. See [Instance IDs](docs/instance-ids.md).
- Every kind of instance is moving onto one foundation. Build what every
  kind has once, as an instance feature, and never add another per-kind copy
  of it. See [Instances](docs/instances.md) for the target, where each part
  stands, and the order of the work.

<!-- intent-skills:start -->

## Skill Loading

Before editing files for a substantial task:

- Run `pnpm dlx @tanstack/intent@latest list` from the workspace root to see available local skills.
- If a listed skill matches the task, run `pnpm dlx @tanstack/intent@latest load <package>#<skill>` before changing files.
- Use the loaded `SKILL.md` guidance while making the change.
- Monorepos: when working across packages, run the skill check from the workspace root and prefer the local skill for the package being changed.
- Multiple matches: prefer the most specific local skill for the package or concern you are changing; load additional skills only when the task spans multiple packages or concerns.

<!-- intent-skills:end -->

## Work

- Use Vite+ (`vp`) and existing Effect patterns.
- Keep `.agents/skills/kiln-cli/SKILL.md` and its topic guides in `references/`
  in sync with CLI changes. Include new guides in `apps/cli/src/skill-bundle.ts`.
- Follow the Testing rules below; prefer browser validation during
  development.
- Hearth, Relays, and the browser export OpenTelemetry traces, logs, and
  metrics through Effect (`packages/telemetry`), configured by `OTEL_*`
  variables. Errors are error logs with `exception.*` attributes and an
  `error.fingerprint` that groups occurrences. They go to whichever OTLP
  backend `OTEL_EXPORTER_OTLP_ENDPOINT` names; Kiln's maintainers read traces
  in Tempo and logs in Loki through Grafana.
- For live telemetry queries, first check the local shell environment for
  `KILN_GRAFANA_URL` and `KILN_GRAFANA_TOKEN`. Use that URL's Grafana HTTP API
  with the token as a Bearer credential; `/api/datasources` lists available
  sources, and `/api/datasources/proxy/uid/<uid>/...` proxies their APIs.
  Prefer this access before SSH or asking the user for connection details.
  Check variable presence without printing the token, and never commit it.
- Name spans with `Effect.fn("Area.operation")` or `Effect.withSpan`, keep
  names stable and put IDs in attributes. Give long-lived loops and workers no
  span of their own, span each unit of work instead, and use metrics, not
  spans, for hot paths.
- `vp run typecheck` also reports Effect's diagnostics (`@effect/tsgo`,
  configured in the root `tsconfig.json`). Fix what it reports; silence a
  justified exception with `// @effect-diagnostics-next-line <rule>:off` and
  a comment saying why.
- Avoid patching framework/library internals unless explicitly given permission.
- Use Sonner for transient feedback and shared tooltips
- Hearth's browser code imports each contract from its module, as
  `@workspace/contracts/instance-id`, never the package root: the root
  re-exports every module, so a page importing it builds every schema before
  it runs, and Hearth's client build refuses it. Server-only code may import
  the root.
- Every change the Relay makes to a game server, App, database, or shared
  infrastructure runs in its operation lanes, naming the lane keys it
  changes, never a lock, queue or busy flag of its own. Hearth's control
  requests declare their locks in `apps/relay/src/operation-plans.ts`; the
  Relay's own timers and workers use `operation()` and `runOperation`
  (`apps/relay/src/operations/operation.ts`) where several share admission,
  tracing and metrics. A Semaphore is only for throughput, persistence order
  or admission pressure, listed with its reason in
  `apps/relay/src/operations/coverage.test.ts`. See
  [Relay operations](docs/relay-operations.md).
- Every change Hearth makes is an operation: define it with `operation()`,
  naming the lane keys it changes, and run it from the server function's
  handler, rather than taking locks, tracing or auditing by hand. One that
  must survive a restart is a durable operation.
  `apps/web/src/server/auth-coverage.test.ts` checks every one does. See
  [Hearth operations](docs/hearth-operations.md).
- Hearth and every Relay run the same Kiln version. Don't build for mixed
  versions: no capability negotiation, feature flags for older peers,
  optional protocol fields kept for compatibility, or fallbacks for a peer
  that lacks something. The one exception is updating: an outdated Relay
  must still be able to connect far enough for Hearth to update it. Some
  older compatibility code remains; don't add to it, and remove it when you
  touch it.
- The Relay drives Docker through its Engine API client
  (`apps/relay/src/docker-engine.ts`). Use the API for what the daemon does,
  run Docker's standalone binaries only for client-side work like Compose and
  builds, and never start the `docker` CLI. See
  [Adding Docker calls](docs/relay-runtime.md#adding-docker-calls).

## Testing

Kiln is tested by using it. The suite is small on purpose, and has been cut
down three times: by default, a change comes with no new test. Check it in the
browser, the CLI or a dev stack instead.

Add or keep a test only when all of these hold:

- What it catches is severe: someone gets access they must not have, a secret
  leaks, data is lost or corrupted, or an update or restore strands an
  existing installation.
- It is silent: someone using the feature normally would not notice.
- Nothing else covers it: types, lint, a database constraint, or another test.
- It is fast and deterministic: no real sleeps, races or polling.

Fixing a bug is not by itself a reason for a test; it must pass the same bar.
Test a rule once, where it is decided, not again for each feature that uses
it. Add a case to an existing file before adding a file: each file costs
seconds of imports. Delete a test that turns flaky rather than retrying it,
unless what it guards is worth fixing it for.

Don't write tests that:

- Assert copy, labels, constants, defaults, CSS classes, or one row of a
  lookup table.
- Re-test a library (Effect, zod, TanStack, React) or what the type system
  already guarantees.
- Assert SQL text, command arguments, call order, call counts, timeouts, or
  internal state. Assert the outcome a caller or user would see.
- Mock the module under test, or mock so much that the test only checks the
  mocks.

How to write them:

- Test through the module's real entry points. Don't export a helper, add an
  optional parameter, make a dependency nullable, or extract a module only so
  a test can reach it. If a pure piece deserves direct tests, give it its own
  module with real callers.
- When a test must replace an external system (network, child process, Docker,
  clock), swap the Effect service or Layer that production already uses for
  it, or fake it at that single boundary.
- Web code that touches MySQL runs against a real database with
  `apps/web/src/test/database.ts`; assert rows and results. A run migrates one
  database and copies it for each worker, so never replay the migrations in a
  test. CI runs these suites on MySQL, and on MariaDB too: those under `src/effect` for a pull
  request, all of them on `main`. Locally run `pnpm dev:docker:test` on the
  box's shared MySQL. Hearth's SQL must work on both, so write
  `LOCK IN SHARE MODE`, `JSON_UNQUOTE(JSON_EXTRACT(...))` and
  `JSON_EXTRACT(?, '$')`, not `FOR SHARE`, `->>` or `CAST(? AS JSON)`.
- Relay code that drives Docker uses the stateful fake in
  `apps/relay/src/test/docker.ts`; assert the resulting container state.
- Control time with Effect's `TestClock` or `vi.useFakeTimers`, never real
  sleeps. Keep tests independent of each other and of run order.
- A durable operation's row says it ended just before its lanes are free. To
  start something after one, wait with `operationsAtRest`
  (`apps/web/src/operations/test/at-rest.ts`), not on the row alone.
- Timeouts only catch hangs, so leave room for a busy box: don't set one below
  the defaults in each app's `vite.config.ts`.
- Every server function must authenticate and every mutating CLI endpoint
  must refuse read-only links; `apps/web/src/server/auth-coverage.test.ts`
  enforces both. Intentional exceptions go in its allowlists with a reason.

## Learning more about Effect

This repository uses the Effect Typescript library.

Before writing any Effect code, first read `node_modules/effect/AGENTS.md`
**completely**, and follow the links in the file when required.

If you need to learn more about particular Effect apis and concepts that the
guide doesn't cover, search through the source code in `node_modules/effect/src`.

## Development and pull requests

- Follow [Development](docs/development.md) for prerequisites, commands,
  worktree naming, local dev access, and cleanup.
- Before changing core components, start `pnpm dev:docker` and confirm Hearth
  loads at the printed URL. Validate user-visible changes in the browser.
  Docs-only work does not need a stack.
- Validate the changed behavior with checks proportionate to the change.
  For simple changes, run only relevant checks; use `pnpm verify` when the
  scope or risk warrants the full suite. Follow
  [Contributing](CONTRIBUTING.md) for PR conventions. When asked to deliver a PR,
  commit, push, and open it ready for review. Never merge it yourself.
- CI tests each PR merged with the latest `main`, so a branch built on an
  older `main` can pass locally and fail in CI. Rebase onto `origin/main`
  before `pnpm verify` and before each push; for a stack, sync the whole
  stack. After each push, review amendments included, check CI before
  pushing again.
- After merge, follow the cleanup instructions in the development guide.

## References

[Pterodactyl Panel](https://github.com/pterodactyl/panel) and
[Wings](https://github.com/pterodactyl/wings) are useful operational references,
but Kiln should be a reimagining, not a clone.
