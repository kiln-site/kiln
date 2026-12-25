# Development

Use the Node version in `.node-version`, pnpm/Vite+, Git, and a local Docker
engine with Compose v2.24.4+ and Linux containers. By default the Relay’s Files page shows the engine host
through `/:/host:rw,rslave`. For a Mac engine that shares individual folders,
put `KILN_DEV_HOST_FILES_OVERLAY=compose.dev.mac-files.yaml` in the primary
checkout’s `.env` before starting the stack. Files then exposes the Mac’s
`/Users`, `/Volumes`, and `/private` with write access. Other files created at
the top level of that view live in a per-stack Docker volume. A fork can
supply its own Compose overlay path relative to the worktree. Keep the base
layout for Linux hosts.

```sh
vp install --frozen-lockfile
pnpm dev:setup
pnpm dev:docker
```

Run `dev:setup` once per clone. It creates `.env` in the primary checkout and
fills missing secrets; linked worktrees share that file. Open the Hearth URL
printed at startup.

A stack is a Hearth and a Relay. They use the box's shared MySQL and Valkey,
which start with the first stack and stay up (see
[Shared services](#shared-services)).

React Scan is opt-in so its instrumentation and toolbar don't delay fresh
dev loads, especially on mobile. Start with `VITE_REACT_SCAN=true pnpm dev:docker`
to enable the toolbar and `window.__hearthRenderAudit` for profiling. Restart
with ordinary `pnpm dev:docker` to disable it again. For a local web process,
use `VITE_REACT_SCAN=true pnpm --filter web dev`.

### On a phone or a slow link

Vite sends Hearth as several hundred separate files, about 50 MB. Over a slow
link the page is drawn long before it answers taps, so its buttons, sidebar and
drawers seem broken. Start the stack with a production build instead:

```sh
KILN_DEV_BUILT=true pnpm dev:docker
```

Everything else about the stack stays the same, [accounts](#accounts) included,
but edits don't show until you run `KILN_DEV_BUILT=true pnpm dev:docker:refresh`,
which builds again. Start with ordinary `pnpm dev:docker` to go back to Vite.

### Recovery code

Development stacks don't ask you to save their recovery code, which is still on
Kiln → Platform admin → Security. To work on the reminder itself, start with
`VITE_RECOVERY_CODE_REMINDER=true pnpm dev:docker`.

## Accounts

**Skip login for development** on the sign-in page opens Hearth as Kiln
Developer, a platform administrator that isn't a real account. The account menu
at the bottom of the sidebar then lists every account on the stack. Choose one
to become it, without its password or two-factor code, and choose Kiln Developer
to go back.

You get an ordinary session, so everything behaves as it would for that person,
including deletions that ask for the account's password. Two kinds of account
need care:

- An account that was invited but never set up is verified when you switch to it,
  as setting it up would do. It still has no password, and its invitation is
  still there to accept.
- A disabled account, or one that signed up and never verified, opens on the page
  that says so. **Sign out** there, then skip login again to get back.

Only `KILN_ENVIRONMENT=dev`, which development stacks set, allows any of this.
Anyone who can open such a Hearth can act as every account on it, so never set it
on an installation people rely on. Changing it later doesn't end the sessions
already started.

## Measuring a Hearth page load

Open the page directly and reload it with React Scan off. In the browser
console, inspect the milestones for this document.

```js
performance
  .getEntriesByType("measure")
  .filter(
    (entry) =>
      entry.name.startsWith("kiln:page:") && entry.detail.navigation === "hard"
  )
  .map((entry) => [entry.name.slice(10), Math.round(entry.duration)])
```

Each duration starts at navigation. Measure a production build. Vite serves
modules individually in development, which can dominate the time to reach the
client entry. A load passes these `kiln:page:` milestones, mostly in this
order.

| Milestone                      | What happened                                                                                                                                       |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scripts_loaded`               | The last script that arrived before Hearth's modules began. It can be the opened route's preloaded code, which doesn't block startup.               |
| `modules_start`                | The first mark in Hearth’s module graph ran. The span’s `kiln.page.dom_interactive_ms` marks the end of HTML parsing.                               |
| `client_entry`                 | The client entry started running after its static imports. Subtract `modules_start` for the time spent initializing modules.                        |
| `router_start`, `router_ready` | TanStack Start began and finished restoring the router and loading the matched route code. Subtract the two for elapsed time.                       |
| `hydrate_start`                | React began rendering the app to hydrate the document. The gap after `router_ready` is mostly waiting for React's scheduler.                        |
| `shell_commit`                 | The monitor's layout effect ran when React committed the app shell. Suspended parts of the page may still be hydrating.                             |
| `hydrated`                     | The first frame callback after the monitor's passive effect ran. The route may still be hydrating.                                                  |
| `table`                        | The first backup name, empty result or error painted. This can precede client startup.                                                              |
| `table_commit`                 | React ran the first layout effect for a settled table, including an empty result or error. Paint and input readiness can happen at different times. |
| `end`                          | The open ended. Its `detail.result` is `ready` when every milestone the page needs was reached, and it carries what the open cost (below).          |

The interval from `hydrate_start` to `shell_commit` includes scheduling time. React hydrates
in a transition and yields to the browser between slices.

Check the table measure's `detail` before comparing runs.

- `kiln.page.table_source` is `element` for a browser-recorded text paint,
  `fcp-estimate` for an earlier first contentful paint when the server table's
  own paint was unavailable, or `frame` for a frame estimate. Browsers without
  Element Timing only report estimates. Compare like sources.
- `kiln.page.table_ssr` says the HTML contained a settled table.
  `kiln.page.table_loading` says a loading state was observed first.
  `kiln.page.table_result` distinguishes rows, empty results and errors.

The document's Server-Timing header shows loader time and individual
reads. Parallel reads overlap. A whole App's volumes can arrive after the
headers are sent, so that read can be missing. Background reconciliation
and later pages do not delay the first table milestone.

In a sampled document trace, count `Auth.identity` spans to see how often
Hearth resolves the current user. `Auth.installation` covers setup discovery
and `Access.pendingInvitations` covers pending scopes. On those spans,
`kiln.auth.acquire_ms` includes queueing and establishing MySQL connections.
`kiln.auth.query_ms` measures command round trips through the driver callback.
The corresponding `_count` attributes count completed operations. Times sum
across operations and can overlap. The Relay and grant reads use Effect SQL
and already have their own spans. On sampled Effect SQL reads,
`kiln.db.acquire_ms` measures time until mysql2 hands over a connection,
including any queueing or connection setup. It is part of the `db.*` span.
A query using an existing transaction connection has no new acquisition.

### What an open cost

The `end` measure’s `detail` and the page span describe the frames and
script responses the browser reported during the open.

- `kiln.page.blocking_ms` sums the browser’s blocking durations for reported
  long animation frames. This is an estimate of main-thread contention.
  `kiln.page.long_frames` counts those frames, and
  `kiln.page.longest_frame_ms` is the longest. Each frame that overlaps
  the open counts in full. A frame still running at the end is missing, as
  are any earlier frames the browser did not buffer. These attributes are
  absent in browsers without Long Animation Frame support.
- `kiln.page.scripts` counts the JavaScript files that arrived during the
  open, `kiln.page.scripts_cached` those that came from a cache or the
  service worker. `kiln.page.script_kb` sums encoded body sizes, including
  cache hits. `kiln.page.script_transfer_kb` sums reported transfer sizes,
  including headers. Both use 1024-byte units. The browser buffers only
  a limited number of resources, so the count can be low in development
  where Vite loads modules individually.
- `kiln.page.route_visit` is `first` until this document completes a ready open
  of the route template and `repeat` thereafter. A full reload resets it.
- `kiln.page.hidden` says the tab was in the background during the open.
  Browsers throttle frames there, so leave those opens out of comparisons.

The history behind these holds numbers only, never URLs or script names.

### Measuring a navigation inside Hearth

Client navigations are timed from the click. Filter for
`entry.detail.navigation === "client"`, and clear the earlier measures with
`performance.clearMeasures()` between runs.

| Milestone                                | What happened                                                                                                         |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `route_loaded`                           | The router had the route's code and its loaders' data. React renders the route next.                                  |
| `route`                                  | The first frame after React committed the route. The gap from `route_loaded` includes rendering and frame scheduling. |
| `identity`, `status`, `content`, `table` | The page's own milestones painted, as on a fresh tab.                                                                 |
| `end`                                    | The open ended, with its cost.                                                                                        |

To tell the cost of a route's first visit from a repeat, compare opens by
`kiln.page.route_visit`. A hover preload can move a first visit’s script
downloads ahead of the click. Compare the route and table milestones separately.

### Sharing directory reads during server rendering

Define `documentRead` once at module scope for an unparameterized read of
viewer-independent data. Parallel page loaders share its pending work and
result until the response is ready or the request is aborted. Reads started
later, including during streaming, run fresh. Treat shared results as
read-only. Filter permissions and format private fields separately for each
caller. Keep selected IDs separate from complete directories. For overlapping
sets of IDs, create a resolver inside the document read (see
`relay-owners.ts`). Never share mutations or long-lived subscriptions. A failed
read can be retried within the same page.

## Access and worktrees

Every engine uses loopback ports by default: Hearth at `http://localhost:3000`,
shared MySQL on 3307, and SFTP on 2022. To share Hearth through your own
HTTPS reverse proxy, point it at the published web port and set `KILN_URL`
in the shell to its external origin when starting the stack. The Relay stays
on the Compose network. Existing OrbStack domain stacks can keep their original
endpoints with `KILN_DEV_NETWORK=orbstack`.

The primary checkout uses project `kiln`. Linked worktrees use the branch name:
`chore/repo-cleanup` becomes `kiln-repo-cleanup`. The name is saved on first
start so branch switches keep the same stack and data. Set `KILN_DEV_PROJECT`
before first start to choose a different name.

For concurrent loopback stacks, choose free host ports:

```sh
KILN_DEV_WEB_PORT=3001 KILN_DEV_SFTP_PORT=2023 pnpm dev:docker:up
```

Set overrides in your shell, not the shared `.env`, and keep them set for
subsequent commands. Use a fresh project when changing network modes because
paired Relays retain their endpoints. Game server port allocations also need
to be unique across running stacks.

## Commands

| Command                   | Purpose                                          |
| ------------------------- | ------------------------------------------------ |
| `pnpm dev:docker`         | Start and follow Hearth logs                     |
| `pnpm dev:docker:up`      | Start in the background and wait until healthy   |
| `pnpm dev:docker:logs`    | Follow Hearth and Relay logs                     |
| `pnpm dev:docker:refresh` | Restart Relay and Hearth                         |
| `pnpm dev:docker:down`    | Stop, preserving data                            |
| `pnpm dev:docker:destroy` | Delete a worktree's stack and everything it owns |
| `pnpm dev:docker:test`    | Run Hearth's MySQL suites on the box's MySQL     |
| `pnpm dev:docker:shared`  | Manage the box's shared MySQL and Valkey         |
| `pnpm dev:docker:s3`      | Manage the tailnet's S3 endpoint                 |

## Shared services

Each Docker engine runs one MySQL (`kiln-dev-mysql`) and one Valkey
(`kiln-dev-cache`), from `compose.dev.shared.yaml`. A stack gets:

- its own database and user, named from a hash of the stack: `s_<hash>` and
  `u_<hash>`. Its tables keep the `kiln_` prefix production uses. A database
  rather than a table prefix per stack, because platform backups dump and
  restore a whole database, and teardown is one `DROP DATABASE`.
- test databases `t_<hash>_test_*`, which its user can create. That user can
  reach nothing else.
- a cache namespace, which Hearth derives from its database, so stacks can't
  read each other's keys.

`pnpm dev:docker:shared status` lists the services, the slice each runs in,
every registered stack with its database and checkout, and any database no
stack owns. The registry is the `kiln_dev.stacks` table on the same MySQL.

| Command                                 | Purpose                                      |
| --------------------------------------- | -------------------------------------------- |
| `pnpm dev:docker:shared status`         | Show services, stacks, and strays            |
| `pnpm dev:docker:shared up`             | Start them; a stack does this itself         |
| `pnpm dev:docker:shared up --recreate`  | Recreate them after a version change         |
| `pnpm dev:docker:shared down`           | Stop them, refusing while stacks run         |
| `pnpm dev:docker:shared remove <stack>` | Clear a stack whose checkout is gone         |
| `pnpm dev:docker:shared destroy`        | Delete them, refusing while stacks have data |

A stack never recreates healthy services, which every other stack on the box
depends on. If it reports another version, `compose.dev.shared.yaml` changed:
run `shared up --recreate` once nothing is busy. Data stays in the
`kiln-dev-mysql` volume.

### Connecting

`pnpm dev:docker:shared status` prints each stack's database. Its user has the
same hash with a `u_` prefix, and its password is `DB_PASSWORD` in `.env`. A
client on the host connects to `127.0.0.1:3307` as that user, or as `root` with
password `kiln-root`. For a shell:

```sh
docker exec -it -e MYSQL_PWD=kiln-root kiln-dev-mysql mysql -uroot
docker exec -it kiln-dev-cache valkey-cli
```

Valkey isn't published to the host and keeps nothing across restarts. It holds
up to 256 MiB and evicts the least recently used keys, which Hearth treats as
misses. A stack's keys start with `kiln:hearth:v1:<digest>:`; list a namespace
with `valkey-cli --scan --pattern 'kiln:hearth:v1:*'`.

### Slices

Development containers belong in the box's memory budget. Docker's own
`cgroup-parent` setting is the way to get them there, because it also covers
the containers a Relay creates:

```ini
# /etc/systemd/system/dockerbudget.slice
[Unit]
Description=Shared Docker daemon and container memory budget

[Slice]
MemoryAccounting=yes
MemoryHigh=7G
MemoryMax=8G
MemorySwapMax=1G
```

```json
{ "cgroup-parent": "dockerbudget.slice" }
```

Put the second in `/etc/docker/daemon.json`, then restart Docker, which stops
every container on the box. Without that restart, set
`KILN_DEV_CGROUP_PARENT=dockerbudget.slice` in your shell to place the shared
services, Hearth and the Relay, but not what the Relay creates.

`dev:docker:up` warns when a container lands outside the slice, and `shared
status` shows where each service runs.

## Tailnet S3

One [RustFS](https://rustfs.com) serves development backups for every box, with
a real certificate through Tailscale Serve. It runs on S02, at
`https://s02.tail3e4733.ts.net:8480`, keeping its data on `/archive`. Tailnet
peers reach it directly. Containers on S02 can't reach Serve, so they go through
a small forwarder on Docker's gateway address, and `dev:docker` picks that route
for itself. Any container on S02 can reach the forwarder, so the endpoint's
credentials are what protect it there.

To use it from a box, add the settings to the primary checkout's `.env`, then
run `pnpm dev:docker:down` and `pnpm dev:docker:up` in each stack, since
`refresh` doesn't change a container's hosts. Get them on S02 with `pnpm dev:docker:s3 env`, and add the
box's name as a prefix, since stack names repeat between boxes:

```sh
KILN_DEV_S3_ENDPOINT=https://s02.tail3e4733.ts.net:8480
KILN_DEV_S3_BUCKET=kiln-dev
KILN_DEV_S3_ACCESS_KEY=...
KILN_DEV_S3_SECRET_KEY=...
KILN_DEV_S3_PREFIX=s01
```

Then, as a platform administrator, add a destination in Hearth with the same
values and these settings:

| Field                | Value                             |
| -------------------- | --------------------------------- |
| Endpoint             | `KILN_DEV_S3_ENDPOINT`            |
| Region               | `us-east-1`                       |
| Bucket               | `kiln-dev`                        |
| Object prefix        | `KILN_DEV_S3_PREFIX`              |
| Path-style URLs      | On                                |
| Private network      | On: tailnet addresses are private |
| Platform destination | On: Kiln's own backups need it    |

Backups land under `<prefix>/kiln/<stack>/`, which `dev:docker:destroy` deletes.

To run the endpoint on a box, or move it:

```sh
KILN_DEV_S3_DATA=/archive/kiln-dev-s3 pnpm dev:docker:s3 up
```

This needs Tailscale with HTTPS on, and the account as a Tailscale operator. It
generates credentials on first run and keeps them, with the data location, in
`~/.config/kiln-dev/s3.env`. `KILN_DEV_S3_DATA` defaults to a Docker volume.
`dev:docker:s3 status` and `dev:docker:s3 down` report and stop it; its data
stays.

## Verification

Before pushing, run the same checks as CI:

```sh
pnpm verify
```

`pnpm verify` runs the four **Code checks** stages, Hearth's MySQL suites
beside the rest, and runs them all even when one fails. It prints one line per
stage, and the whole output of any that failed; each stage's output is in
`artifacts/verify/<stage>.log`. The command uses the box's shared MySQL for
Hearth tests, starting it if needed, and never silently skips database tests.
Tests run as the stack's own user, in databases only it can reach, so stacks'
runs can't touch each other's data.

| Command              | Checks                                               |
| -------------------- | ---------------------------------------------------- |
| `pnpm verify static` | All package typechecks and `vp check`                |
| `pnpm verify tests`  | Every test that needs no database, Hearth's included |
| `pnpm verify hearth` | Hearth's real-MySQL suites                           |
| `pnpm verify build`  | All package builds and the generated route tree diff |

Use individual stages and targeted tests while iterating. For example,
`pnpm dev:docker:test src/server/auth-coverage.test.ts` and
`pnpm verify hearth src/server/auth-coverage.test.ts` both use the shared
Hearth stage, which runs whichever tests it is given. A Hearth test file with
a `describeMysql` suite is one of the real-MySQL suites; any other needs no
database. Validate user-visible changes in the browser.

To use a disposable MySQL outside the dev stack, set `KILN_TEST_MYSQL=1`
and `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USERNAME`, and `DB_PASSWORD`.
`DB_NAME` must end in `_test`; the test runner migrates one database and
copies it for each worker. CI supplies these variables for its containers.
Some installations run Hearth on MariaDB, so CI runs the suites there too:
those under `src/effect`, Hearth's migrations and queries, for a pull request,
and all of them once it is on `main`. Point these variables at a
`mariadb:11.8` container to check a query there.

The build stage writes to `artifacts/verify/build-output.log`, then prints the
log and returns the build's exit status. This avoids Vite+ output-forwarding
errors on long asset lists. A successful build also requires
`apps/web/src/routeTree.gen.ts` to match the checked-in version.

Native CLI platform checks and container-image builds remain separate CI
workflows; `pnpm verify` covers the Code checks workflow.

`vp run typecheck` uses the pinned tsrs compiler with two checkers per package
and checks packages one at a time to leave resources for parallel work. Package
tasks remain cached by Vite+; use `vp run --filter web typecheck` for Hearth-only
work. tsrs is experimental and follows TypeScript 7; keep its exact version
pinned and validate upgrades against the package checks. TypeScript remains
installed for editor support and declaration builds. Ordinary `vp check` still
runs type-aware lint rules without a second compiler check.

The typecheck runs tsrs through `@effect/tsgo`, which adds Effect's diagnostics,
such as an Effect that is built but never run. They are configured once, in the
root `tsconfig.json` that every package using Effect extends; errors and
warnings fail the task, suggestions stay out of its output. The task asks
`@effect/tsgo` for its patched build of the installed tsrs version and fails
when that version has none, so move tsrs only to a version `@effect/tsgo`
supports, updating `@effect/tsgo` first when needed. The patched
builds don't run on Linux musl. Silence a justified exception with
`// @effect-diagnostics-next-line <rule>:off` and a comment saying why.

## Marketing site

`apps/marketing` is the public site at kiln.site, a separate TanStack Start app
with no database or Relay. It needs no Docker stack:

```sh
pnpm --filter marketing dev
```

It serves `http://localhost:3100`. `KILN_HEARTH_URL` (default
`https://panel.kiln.site`) is where Log in, Sign up, and plan buttons point.
The site serves its own guides at `/docs`. `KILN_SITE_URL` (default
`https://kiln.site`) sets the canonical origin for pages and Markdown links.
Both settings are read at request time. Static files in `apps/marketing/public`
use `https://kiln.site`.

### First load

Pages paint from their own HTML. Keep it that way:

- `vp run marketing#build` renders every page in the sitemaps and works out the
  styles each part of the site needs for its first paint
  (`scripts/critical-css.mjs`). `scripts/serve.mjs` puts them in the page and
  loads the full stylesheet without blocking. The dev server serves the
  stylesheet as usual, so measure a build:
  `PORT=3101 node scripts/serve.mjs` in `apps/marketing`.
- The home page's console is rendered on the server. Its history is a million
  lines, each worked out from its position when it's drawn or searched, so none
  are stored, and what it draws has to come out the same on the server and in
  the browser.
- Effect and zod can't be in what a page loads as it opens, and
  `@workspace/contracts` can't be imported from its root. The build fails and
  names the file that did it (`light-first-load.ts`, and
  `apps/web/scripts/browser-contracts-by-module.ts`, which Hearth's build uses
  too). Hearth's components can bring either in.
- Load what opens on a click, like menus and search, on demand
  (`src/components/on-demand.tsx`). Anything drawn only in the browser waits for
  the full stylesheet (`src/lib/styles-ready.ts`).

### Writing guides

When a user-facing feature changes, update its guide and any walkthrough
in the same PR. Check paths and labels against the rendered Hearth
components. Watch for redirects and placeholder pages in navigation.
Verify example flags with `kiln … --help` and Kiln files against the
current contract.

Add a flat `apps/marketing/content/<slug>.md` file and list it in
`apps/marketing/src/content/navigation.ts`. Begin with an H1, a blank line,
a one-line summary and a blank line. Link within the guides as
`[Add a Relay](/relays)`. The build checks pages and heading fragments,
highlights code, and indexes sections for search. Keep commands consistent
with the CLI skill. Use only example values and explain the expected result.

A fenced `walkthrough` block containing the scene name on its own line
loads a player from `src/components/walkthroughs`. Keep the instructions
in the article too. Scenes use local values and never need a running Hearth.
The server strips scene markers from Markdown. Use `/docs.md`,
`/docs/<slug>.md` or send `Accept: text/markdown`. Plain curl requests
also get Markdown. `/docs/llms.txt` indexes the guides and `/llms-full.txt`
combines them.

### Site analytics

Optional Umami tracking uses two runtime environment variables on the marketing
app (see `.env.marketing.example`):

```sh
KILN_WEB_ANALYTICS_URL=https://stats.example.com/script.js
KILN_WEB_ANALYTICS_WEBSITE_ID=your-umami-website-id
```

Use the full tracker script URL from Umami's website settings, including any
custom `TRACKER_SCRIPT_NAME`, and that website's ID. Both values are public.
The script loads with `defer` and Umami tracks client-side page navigations
automatically. It also reports each page's web vitals (`data-performance`),
which Umami shows under the website's **Performance**, and tags everything with
the commit the site was built from (`data-tag`), so two releases can be
compared. A visit that opens on the home page sends a `Console demo ready` event
with how long the console took to work, as a range like `1-2s`. Leaving either
variable unset disables tracking; invalid or non-HTTP(S) URLs also disable it. No rebuild is needed when changing these
variables; restart the marketing app. Umami's database URL and authentication
secrets belong on the Umami app, not the marketing app.

`/install` serves `apps/marketing/install.sh` as plain text, for
`curl -fsSL https://kiln.site/install | sh` (see [Self-hosting](self-hosting.md)).
It's bundled when the site builds, so kiln.site serves the script from the
commit it deployed. Edit it there; the Marketing image workflow already runs for
changes under `apps/marketing`.

The site counts `/install` downloads by kind of client (curl, wget, browser,
or other, from the User-Agent, which isn't kept) as
`marketing.install.downloads`, and takes the installer's events at
`POST /api/telemetry/install`, validated against a fixed schema, as the
`marketing.install.events` counter and one log per event. The copy buttons
send a `Copy install command` event to Umami when it's loaded. The counters
and logs are exported over OTLP like Hearth's (`packages/telemetry`),
configured by `OTEL_*` variables on the marketing app at runtime; without
`OTEL_EXPORTER_OTLP_ENDPOINT` nothing is exported. The served script carries
the site's commit (`SOURCE_COMMIT` at build) as its version, and sends its
events to the serving site's own `/api/telemetry/install`, only when
`KILN_SITE_URL` is set to an http(s) address. Unlike canonical links, this
doesn't fall back to `https://kiln.site`: a deployment without `KILN_SITE_URL`,
or with one that isn't a URL, serves a script that sends nothing, so
kiln.site's own deployment must set `KILN_SITE_URL=https://kiln.site` to get
its installs' events. Without it, the install command the site shows uses
the address the page was requested at, so a fork's site shows its own. The
copy in the repository names no destination and sends nothing. To try the installer's events locally, run the script the dev site
serves with `KILN_SITE_URL=http://localhost:3100`, or any copy with
`KILN_TELEMETRY_URL=http://localhost:3100/api/telemetry/install`.

The site serves the Terms of Use and Privacy Policy at `/terms` and `/privacy`.
Hearth's footer links to them, and Hearth's own `/terms` and `/privacy`
redirect there, on any panel running Kiln's official images, since those send
QuartzDev telemetry. A fork's panel (one whose repository, `KILN_GIT_REPO` or the
one built into its image, isn't `kiln-site/kiln`) links to `/forks-legal`
instead: an unindexed page saying Kiln doesn't run that panel, with `from` set
to the panel's `KILN_URL`. `KILN_MARKETING_URL` overrides both with another
site's `/terms` and `/privacy`. Choosing a
paid plan opens Hearth's sign-up with `plan` and `interval` parameters and a
`redirect` to `/settings/billing` carrying the same choice.

Its console and editor demos render Hearth's own components from
`apps/web/src`, which the site resolves through the `@/` alias; site code uses
`~/`. Build with `vp run marketing#build` and serve with
`pnpm --filter marketing start`.

The **Marketing image** workflow builds `ghcr.io/kiln-site/marketing` on PRs
that touch the site or the Hearth code it renders, and publishes `latest` and
`sha-<commit>` from `main` when the `PUBLISH_IMAGES` variable is `true`. It
isn't part of a Kiln release, so self-hosted installs never pull it. The image
listens on port 3000 and takes the same three URLs:

```sh
docker run -p 3000:3000 -e KILN_HEARTH_URL=https://panel.kiln.site \
  ghcr.io/kiln-site/marketing:latest
```

The first publish creates the GHCR package as private. Make it public in the
package's settings, as with the other images (see [Forking](forking.md)). Run
the workflow by hand to publish without a change.

## Pull requests

See [Contributing](../CONTRIBUTING.md) for branch names, PR titles and
descriptions.

## Cleanup

After merge, run `pnpm dev:docker:destroy` before removing the worktree and
merged branches, then update `main` with `git pull --ff-only`.

| Layer                  | Removed by `dev:docker:destroy`               |
| ---------------------- | --------------------------------------------- |
| Hearth and Relay       | Containers, Compose networks and volumes      |
| What the Relay created | Containers, networks and volumes it owns      |
| Shared MySQL           | The stack's database, test databases and user |
| Shared Valkey          | The stack's keys                              |
| S3 endpoint            | Backups under `<prefix>/kiln/<stack>/`        |
| Registry               | The stack's row, last                         |

Destroy stops the stack's writers first and clears its registry row last. If a
step fails it says so and exits non-zero; run it again to finish. A stack being
destroyed can't start. Destroy stops before deleting anything when it can't read
the registry, and it deletes only names the registry records and Docker
resources carrying the stack's labels.

| Situation                  | What to do                                |
| -------------------------- | ----------------------------------------- |
| Finished worktree          | `pnpm dev:docker:destroy`, then remove it |
| Keep data, free memory     | `pnpm dev:docker:down`                    |
| Worktree already removed   | `pnpm dev:docker:shared remove <stack>`   |
| Primary checkout           | `pnpm dev:docker:down`                    |
| Reset the primary checkout | `pnpm dev:docker:destroy --primary`       |
| No stacks left on the box  | `pnpm dev:docker:shared destroy`          |

`shared remove` refuses while the checkout exists or the stack's containers do.
Destroy refuses the primary checkout's unscoped Relay resources. `--primary`
deletes its data but not those resources, and refuses while any unscoped
workload exists, since it might need that Relay to manage it or belong to
another Relay on the box.

A stack from before shared services has its own MySQL, which this revision
can't run. Starting one stops with a message: `pnpm dev:docker:destroy` deletes
it and its data, including that MySQL. To keep the data, stay on an older
revision. Stacks on older revisions keep running as they are.
