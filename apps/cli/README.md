# Kiln CLI

Command-line access to Kiln and self-hosted Hearth instances. The CLI uses
readable tables, plain log and file output, and concise status messages.

## Install

On Linux or macOS, Kiln's installer downloads the CLI for you:

```sh
curl -fsSL https://kiln.site/install | sh -s -- --cli
```

It installs the newest stable release, or with `--nightly` the newest nightly;
until Kiln's first stable release, both get the newest nightly. The binary goes
in `/usr/local/bin` when run as root, else in `~/.local/bin`, which the installer
tells you to add to `PATH` if it isn't there. It checks the download against
GitHub's SHA-256 digest and size, and that it runs and reports the release's
version, before putting it in place. Running it again installs a newer release
if there is one; `kiln update` does the same. With `--url`, it ends by showing
the `kiln login` command for that Kiln.

Or run it through npm, without a global install:

```sh
npx kiln-cli --version
npx kiln-cli login
```

Or install it globally. The npm package is named `kiln-cli`; both installation
methods expose the `kiln` command. The package is a small bootstrap: on first use,
it downloads the newest complete nightly binary for your OS and architecture from
GitHub and verifies its SHA-256 digest, size, and version. Later invocations start
that local binary without a network check. Node.js 20+ runs the launcher; the CLI
itself runs on its bundled Bun runtime. Installation works with lifecycle scripts
disabled. GitHub must be reachable on first use and the package directory writable.

```sh
npm install --global kiln-cli
kiln login
```

For a fresh install, select stable with `KILN_CLI_CHANNEL=stable`, or pin an exact
GitHub release with `KILN_CLI_VERSION` (without the leading `v`):

```sh
KILN_CLI_CHANNEL=stable npx kiln-cli --version
# Or, in a fresh npm installation/cache:
KILN_CLI_VERSION=0.1.0-nightly.20261022.075517 npx kiln-cli --version
```

These settings apply only to the first download. The npm version identifies the
bootstrap, so pinning an npm version does not pin the CLI binary. A cached `npx`
installation keeps its binary until updated with `kiln update` or reinstalled.

For a standalone installation, download the archive for your OS and architecture
from your distribution's GitHub release: Linux and macOS use `.tar.gz` (x64 or
ARM64), and Windows uses `.zip` (x64). Extract `kiln` or `kiln.exe` into a directory
on your `PATH`. These binaries do not require Node.js or Bun. Both npm and
standalone installations support `kiln update`.

The macOS binaries are not notarized, so macOS refuses to open one extracted
from a browser download. Download with `curl` instead, or clear the quarantine
flag after extracting:

```sh
curl -fsSL <archive-url> | tar -xz kiln
# or, for a browser download:
xattr -d com.apple.quarantine kiln
```

Update an existing global CLI installation with:

```sh
kiln update
```

The updater downloads the matching binary from the GitHub repository embedded
in your build. Stable installations stay on stable releases; nightly installations
stay on nightlies. It verifies GitHub's SHA-256 digest, size, and the executable's
version before replacing the installed binary. It never runs npm, pnpm, or Bun.
The installation directory must be writable. This updates only the CLI, not
Hearth or any Relay, and does not require a Kiln login.

For npm installations, the updater replaces the private binary inside the CLI
package. New CLI releases do not require new npm publications. Reinstalling the
bootstrap with `npm install --global kiln-cli@latest` (or your distribution's
package) lets a fresh installation download from GitHub again. npm records the
bootstrap version; `kiln --version` reports the executable's actual version.

On Windows, the running executable is moved to a `.old` file until a later update
can remove it. An interrupted download leaves the current executable in place.

A version difference never blocks a command. When a release build of Hearth
reports a newer version, the CLI prints one hint on stderr for that command.
Run `kiln update` if the channels match. If one is stable and the other
nightly, install the CLI matching Hearth's release. Local commands have
no Hearth response to check.

Successful `--json` output stays clean, including streams. Errors can carry
a version hint in `error.hint` when the request or response looks incompatible.
The original error and exit code still apply. Check what took effect before
retrying a change.

## Offline guides

Run `kiln about` to find this build's CLI reference, Kiln file format and
source repository. Release builds link to their tag in the distribution's
repository. `kiln about --json` includes the skill version, SHA-256 digest
and available topics.

```sh
kiln skill show
kiln skill show apps
kiln skill show files --json
```

These commands read the guide built into the executable without signing
in or contacting Hearth. Omit the topic for the overview. With `--json`,
the selected guide has `topic`, `version` and Markdown `content`.

## Install the agent skill

The executable includes the complete skill for its release. No package
manager, sign-in or network request is needed once the binary is installed.

```sh
kiln skill install --dry-run
kiln skill install
kiln skill status --json
kiln skill update
```

The default scope is the current directory. Pass `--global` to any of
these commands to use your home directory instead. Start a fresh agent
session after installing. `kiln update` changes the executable. Run
`kiln skill update` separately in each project or with `--global` to
refresh its installed copy.

Kiln writes `.agents/skills/kiln-cli` with its version and digest in
`.kiln-skill.json`. It adds a Claude link and links for existing Cursor
directories and global Codex installations. Existing unrelated links and
redirected directories are left alone. Both install and update support
`--dry-run` and refuse edits or unrecognized installations. Install can
also refresh an unmodified copy or repair missing links. Status reports
`missing`, `current`, `outdated`, `modified` or `unmanaged` for the copy,
with separate states for agent links.

If another tool installed the skill, keep using that manager or remove the
old copy before installing with Kiln. For a copy from skills.sh, run
`npx skills remove kiln-cli --global` (omit `--global` for a project), then
`kiln skill install --global`.
The [repository skill](../../.agents/skills/kiln-cli/SKILL.md) tracks the
repository revision and may describe a different release.

## Build locally

```sh
pnpm --filter kiln-cli build
./apps/cli/dist/kiln --version
```

Bun compiles the app into `dist/kiln`; Bun does not need to be installed on
the machine running that executable. Local macOS builds are ad-hoc signed with
the JavaScript runtime entitlements required by Bun. Set `KILN_GIT_REPO` at build
time to your GitHub repository URL (or `owner/repository`) to embed the update
source. Release workflows set this to their own repository automatically; runtime
environment variables cannot redirect a published binary's updates.

## Authenticate

```sh
kiln login
kiln login https://hearth.example.com --name workstation --no-open
kiln login --email me@example.com
```

Login honors `KILN_URL`, the selected saved profile and, for a new profile, the
active profile's URL before the build's default URL. Official builds default to `https://kiln.site`; fork builds can set their own default. In a terminal the command opens a
browser (unless `--no-open`) and waits while you approve the sign-in. Self-hosted Hearth installations are
selected with the positional URL or `--url`. The browser page shows every
account signed in on that browser, links the CLI as the one you choose there
(without switching the browser's own account), and can sign in another.
`--email` names the account the page chooses first; it is only a hint, and
the CLI says which account it signed in as.

### Profiles

Each profile is one signed-in account. `--profile <name>` picks one for a
single command; `kiln profile` manages them:

```sh
kiln profile list                          # * marks the active profile
kiln profile use work                      # use it for every command
kiln profile add work --email me@work.com  # sign in to another account
kiln profile remove work                   # sign out and forget it
```

`kiln profile add` signs in the same way as `kiln login --profile <name>`,
on the active profile's Hearth unless given a URL, and refuses a name that
is already saved. `kiln profile remove` signs out the same way as
`kiln logout`, but always revokes the profile's own saved credential, never
one from `KILN_TOKEN`.

`KILN_URL` and `KILN_TOKEN` can bypass the saved profile in CI or scripts.
A saved credential is sent only to the Hearth it was saved for: a `--url` or
`KILN_URL` with another scheme, host or port needs `--token` or `KILN_TOKEN`
too, and the CLI never follows a redirect from Hearth.
Interactive logins store credentials in macOS Keychain or Windows Credential
Manager. The profile URL and credential reference remain in the owner-only Kiln
config file. Existing plaintext profiles migrate automatically the next time the
CLI needs their saved credential. Explicit token overrides bypass migration,
and login or logout can replace or remove a legacy profile directly. If a
native manager temporarily cannot store a legacy credential, the CLI uses the
existing token for that command, leaves it pending, and retries on later use.

When a supported system credential manager is unavailable, such as on a
headless Linux host, the CLI falls back to storing the credential in the
owner-only config file and prints a warning during login. If a manager exists
but cannot store the credential, the warning identifies that failure instead.
`kiln logout` tries to revoke the active credential, then removes its profile
and deletes its system credential, even if Hearth couldn't be reached to
revoke it. No other profile becomes active: later commands say the profile
isn't saved and list the saved ones until you choose one with
`kiln profile use` or run `kiln login`.

## Discover and operate

`kiln variables list` shows the saved variables you can access across
Personal, group, Relay and App scopes. Add `--json` for names, references,
scope details, IDs and notes. The API never returns their values.
For a Kiln file that requests `{{ var.TOKEN }}`, use the selected source's
ID with `kiln apps create ... --shared-variable TOKEN=variable-id`.
App-scoped variables stay with their App. Personal variables can only be
granted to Apps you own.

```sh
kiln relays list
kiln relay info <relay-id>
kiln relay update <relay-id> --hostname relay.example.com
kiln activity list --limit 200
kiln list
kiln list --kind app
kiln info <id>
kiln logs <id> --follow
kiln power <id> restart
kiln deploy <id> --no-cache
kiln rename <id> "New name"
kiln limits <id> --memory 6GiB --cpu 2
kiln limits <app-id> --service web --memory 1GiB
kiln delete <id> --confirm "<name>" --storage local
kiln delete <id> --confirm "<name>" --no-backup
kiln servers list
kiln servers create <relay-id> paper --name survival --memory 4GiB --disk 25GiB
kiln server info <server-id>
kiln server startup <server-id> --memory 6GiB --java-version 25
kiln server brick <server-id> fabric --game-version 1.21.11
kiln server console <server-id> "say deploy complete"
kiln bricks list --kind app
kiln sources list
kiln sources repos [<source-id>]
kiln registries list
kiln registries add ghcr.io --username octocat --relay <relay-id>
kiln registries update <login-id> --password-stdin < token.txt
kiln registries remove <login-id>
kiln apps create <relay-id> docker-image --name web --variable image=nginx:alpine --variable port=80
kiln apps create <relay-id> compose --name stack --file ./compose.yml
kiln apps create <relay-id> dockerfile --name api --repo owner/api --new-database postgres
kiln apps create <relay-id> --name site --repo owner/site --source <source-id> --kiln-file follow
kiln app auto-deploy <app-id> off
kiln variables list --json
kiln app env list <app-id>
kiln app env set <app-id> --file - < secrets.env
kiln app env unset <app-id> OLD_FLAG
kiln app config <app-id> --image nginx:1.27-alpine
kiln app config <app-id> --registry-login <login-id>
kiln app brick <app-id> --variable metric_days=180
kiln app source <app-id> --repo owner/site --branch main --deploy
kiln app kiln-file follow <app-id>
kiln apps create <relay-id> beszel-agent --name agent --variable-file - < agent.env
kiln databases create <relay-id> postgres --name app-db --variable version=16
kiln database connections <database-id>
kiln database connect <database-id> <app-id>
kiln database disconnect <database-id> <server-id>
kiln database import <database-id> dump.sql
kiln groups list
kiln group info <group-id>
kiln group create "Survival" <server-id> <database-id>
kiln group add <group-id> <app-id>
kiln group remove <group-id> <app-id>
kiln group split <group-id> <app-id> --name "Staging"
kiln group rename <group-id> "New name"
kiln group delete <group-id> --confirm "<group name>" --delete <app-id>
kiln domains list <id>
kiln domains sync <id>
kiln domains add <server-id> play.example.com
kiln domains add <app-id> shop.example.com --port 3000 --primary
kiln domains add <database-id> --port 5432
kiln domains update <app-id> shop.example.com --www redirect --proxy
kiln domains remove <id> <hostname>
kiln domains primary <id> <hostname>
kiln ports list <id>
kiln ports add <server-id> --name "Voice chat" --internal 24454 --protocol udp
kiln ports update <server-id> primary --public 25566
kiln ports remove <server-id> "Voice chat"
kiln ports add <app-id> --internal 80 --public 8080
kiln volumes list <relay-id>
kiln volumes info <relay-id> uploads
kiln volumes create <relay-id> uploads
kiln mounts list <app-id>
kiln mounts add <app-id> /data --volume uploads
kiln mounts update <app-id> /data --read-only
kiln files list <id> .
kiln files read <id> server.properties
kiln files write <id> server.properties ./server.properties
kiln files download <server-id> logs/latest.log ./latest.log
kiln files upload <server-id> ./plugins/example.jar plugins/example.jar
kiln files upload <id> https://example.com/example.jar plugins/example.jar
kiln backups list --limit 200
kiln backups list <server-id> --status available
kiln backups list <relay-id> --volume uploads
kiln backups create server <server-id> --storage local --name "Before update"
kiln backups create database <database-id> --storage <destination-id>
kiln backups create server <server-id> --storage local --mode full
kiln backups create volume <relay-id> uploads --storage local
kiln backups create app <app-id> --storage local --stopped
kiln backups sync
kiln backup restore <backup-id>
kiln backup download <backup-id>
kiln backup download <backup-id> ./backup.zip --force
kiln backup delete <backup-id> --confirm <backup-id>
```

Every instance is addressed by its 12-character ID alone. The generic verbs
(`list`, `info`, `power`, `deploy`, `rename`, `limits`, `delete`, `logs`,
`console`, `files`, `ports`) take any kind; the kind nouns (`kiln servers list`,
`kiln app deploy <id>`, `kiln database limits <id>`) are the same with the
kind checked. A kind without a verb, such as a tunnel's limits, is refused by
Hearth with its reason. Files are a game server's and an App's; a database
has none to browse. Ports are a game server's and an App's. A game server's
Brick and startup and its console are a game server's alone.

`kiln relay info` shows where Hearth connects, the host the Relay advertises
for SFTP and the target Kiln uses for managed web DNS. These can differ on
purpose. After an IP change, `kiln relay update --hostname` changes where
Hearth connects. If the DNS target is stale, check `KILN_RELAY_GAME_HOST`
and `KILN_RELAY_HOST` on the Relay. Once it reports the right target, use
**Sync DNS records** on Hearth's Domains page.

`kiln servers create`, `kiln apps create` and `kiln databases create` make
an instance on a Relay from a Brick; `kiln bricks list` shows the Bricks you
can create from and the variables each takes, with what each is for.
`--variable key=value` sets one, and
`--variable-file` reads `key=value` lines from a file (`-` for standard
input), which keeps a secret out of shell history. An App whose Brick builds a file takes it from a GitHub repository with
`--repo` (one a source of yours includes, `kiln sources repos`) or from a
local file with `--file` (`-` for standard input). Use only one of these flags.

If several of your GitHub sources can read repositories, run
`kiln sources list` and pick the account that has access to the repository.
Check with `kiln sources repos <source-id>`, then pass that ID with
`--source <source-id>` to `kiln apps create`. With one usable GitHub
source of your own, you can leave out `--source`.

`--new-database <brick>` makes a database for the App, and `--database <id>`
connects one. A repository with a [Kiln file](../../docs/kiln-file.md) takes no Brick:
`--repo` with `--kiln-file follow` or `--kiln-file init` makes the App the
file describes, with the databases it names: `--kiln-database
key=<database-id>` uses one already on the Relay for one of them, and
`--no-group` keeps the App and those made with it out of a group. An App
whose source couldn't be saved, whose first deployment couldn't be asked
for, whose Kiln file's routes couldn't be saved, or that couldn't be put in
a group is still made: the command exits 0 and warns on stderr, and
`--json` answers `sourceError`, `deployError`, `routeError` and
`groupError`.

Use `kiln apps create --no-deploy` to set secrets or seed a database before
the first deployment. This works with a Brick or a Kiln file. With
`--repo`, later pushes can still deploy the App. Add `--no-auto-deploy` to
prevent that during setup, then turn it back on when ready.

```sh
kiln apps create <relay-id> --name site --repo owner/site --kiln-file follow \
  --no-deploy --no-auto-deploy
kiln app env set <app-id> --file .env
kiln wait <database-id>
kiln database import <database-id> seed.sql
kiln deploy <app-id>
kiln app auto-deploy <app-id> on
```

A variable's value is written as it is, `port=80` or `debug=true`: Hearth
reads it as the Brick's input holds it. `kiln app auto-deploy <id> on|off`
turns deploying each push to an App's branch on or off, and `kiln app info`
shows which it is. `kiln app env list|set|unset` changes an App's
environment one variable at a time and lists the names, never a value; a
value given on the command line lands in shell history, so `--file -`
reads `KEY=VALUE` lines from standard input. Each says which names it set,
removed, found already that value or not set, and a change that changes
nothing saves nothing. `kiln app config` shows what an App runs, its start
command, health check and published ports, and changes what it runs
(`--image`, `--compose`, `--dockerfile`), its start command and health check,
saying when an App that runs a Compose file doesn't use its start command,
health check and ports; its ports change with `kiln ports`. `kiln app brick`
shows the answers an App can change of the Brick it was installed from, and
changes them with `--variable key=value`, or `--variable-file -` for a
secret, whose value is never shown. `kiln app source` makes a GitHub repository its
source, and `kiln app kiln-file follow|unfollow` has it follow the Kiln
file there or stop. Each waits for the App's next deployment (`kiln deploy
<id>`), except following a Kiln file, which deploys.

`kiln database connections <id>` lists the game servers, Apps and other
databases a database is connected to, among those you may see, and whether
each has joined its network; it takes the database's network permission.
`kiln database connect <id> <instance-id>` and `disconnect` change one, on
the same Relay, as the database's Network page does: its containers join at
once, and one without them yet joins when it next deploys or starts, as the
command says.

`kiln database import <id> <dump>` runs a SQL dump into a database as its
Settings page does, from a file or from standard input with `-`: a text
dump from mysqldump, mariadb-dump or pg_dump, or a PostgreSQL custom-format
dump (`pg_dump -Fc`). It needs the database's import permission. Pass the
original dump, decompressing a `.gz` file first. The CLI compresses the
upload as it reads it. Hearth checks that the Relay received the complete
dump before running one import. The 20 GiB limit applies to the original
bytes.

HTTP 413 (`http_413`) means a request body limit was exceeded. The upload
is still one request, and some dumps compress very little. Check each proxy
and CDN in front of Hearth. Raise the body limit for
`POST /api/cli/v2/instances/<id>/import` or use a trusted direct HTTPS
address for the same Hearth. Sign in separately for a different address
and confirm the target with `kiln whoami`. Check the database before trying
again. The CLI never retries the import automatically.

If Hearth reports 413 while sending the dump to the Relay, check the limit
between Hearth and the Relay instead. That upload carries the full
uncompressed dump and the import has not started.

`kiln groups list` and `kiln group info <group-id>` show groups of game
servers, Apps and databases, with the members you may see. `kiln group
create`, `add`, `remove`, `split` and `rename` change them as a group's
page does, naming members by their instance IDs; an instance is in one
group at most, and a group ends when its last member leaves. `kiln group
delete` asks the group's name and your password, and deletes the members
named with `--delete` along with it; the rest stay, in no group.

`kiln domains` lists, adds, changes, removes and stars a game server's, an
App's or a database's domains: a game server's join addresses (with
`--port` or `--redirect-to`, web routes), an App's web routes, a database's
public names. A join address or a database's name is generated when the
hostname is left out. `list` shows whether each name goes through
Cloudflare's proxy and a web route's options that differ from a new
route's. `add` and `update` set a web route's label, `www`, HTTPS redirect,
path stripping and redirect, and Cloudflare's proxy where Kiln keeps the
name's DNS record; `update` also moves a web route's port or service, or a
database's public port. Removing asks nothing; a database's last public
name closes it to the internet. Where several web routes share a hostname,
`--path` names one (`none` for the route with no path).

After a Relay changes its public address, verify the address it advertises.
Run `kiln domains sync <id>` to update one instance's managed DNS records.
External records stay with their owner. The count includes hostnames that
were already current. On partial failure, check `kiln domains list <id>`
before retrying. Check HTTPS separately after the DNS change.

To stage a new hostname with bundled Traefik, pass `--defer-certificate`
to `kiln domains add`. Use `kiln domains check <id> <hostname>` to refresh
DNS and `kiln domains retry <id> <hostname>` to request its certificate.
Only use `retry --force` after verifying the challenge reaches this
Relay. It bypasses DNS checks and still respects rate limits.
See [Certificates](../../docs/domains.md#certificates).

`kiln ports` lists, adds, changes and removes a game server's or an App's
ports, one at a time (`kiln server ports` and `kiln app ports` with the kind
checked); Hearth decides what each kind's port takes and refuses the rest.
A game server's port is named by its ID or, where only one has it, its
name, and needs `--name` when added; it gets the public port `--public`
asks for, or one the Relay picks. Only the game port's public port moves;
only a port added to the server is removed. A running game server restarts
to apply a change, which the command says (`restarting` in `--json`),
except a game port given to a running server that has none, which opens
when it next restarts (`restartRequired`). An App's port has no name: it is
named by its public port and protocol (`8080-tcp`) or its public port
alone, is TCP or UDP, and is published on `--public` or its internal port.
An App's change takes effect when it next deploys (`deployRequired`), which
the command says with what to run. An update that leaves the port as it is
saves nothing.

Deleting asks for the instance's exact name with `--confirm` and, by default,
your account password. Use the terminal prompt or `--password-stdin`.
Where a [policy](../../docs/security-policies.md) exempts your CLI link,
pass `--no-password` instead. JSON mode requires one of these two flags.
Choose `--storage` for where its final backup goes or `--no-backup` to
delete it without one. A final backup Hearth can't take, such as an App's,
is refused rather than skipped. A deletion that outlasts Hearth's wait goes
on in the background; the CLI says so and succeeds.

Limits take `none` for no limit; memory is at least `64MiB`, CPU at least
`0.1` cores and disk at least `0.1GiB`, matching the Relay's allocation
minimum. An App's are one service's, named with `--service` when it has
several. `--limit` takes logs 1–5000, activity 1–2000, backups 1–1000. Server backups default to incremental restic snapshots and go to
the Relay or one S3-compatible destination. `files write` writes a text
file of at most 2 MiB, creating it in a folder that exists; larger files go
through `files upload`. `files read` prints a file of at most 2 MiB; a game
server's larger file comes with `files download`. `files list` shows folders
first, then files, each by name; `--json` keeps Hearth's order.

Local uploads and downloads use the Relay SFTP endpoint, which serves game
servers' files, and verify its advertised SSH host-key fingerprint. HTTPS
upload sources are downloaded directly by the Relay through the
authenticated control channel and reject private or reserved network
destinations. Everything else uses the CLI API. A backup download's signed
link is never printed. Both downloads save into an owner-only temporary file
that takes the destination's name once it is whole, and replace an existing
file only with `--force` (which a filesystem without hard links needs for
any download). Read-only credentials can discover authorized
resources, follow logs, read files and download backups, but cannot change
anything.

Add `--json` to any command for one JSON document on stdout, with errors as
one JSON object on stderr (help and `--version` print text). A command
prints no progress then, except `login`, whose sign-in URL and code are one
JSON line on stderr. The exit code is 0 on success, 1 when Hearth refuses
(or a tunnel's change failed on a gateway), 2 for a usage error, 3 when not
signed in, 4 when forbidden, 5 when Hearth can't be reached or doesn't
answer in time, and 130 when interrupted. `relays list` shows no count of
game servers (`kiln list --relay <id>` does), and `activity list` names the
`TARGET` of any kind.

## Private HTTPS for Apps

For an authenticated Tailscale tunnel, use the first suffix shown by
`kiln info`. Deploy the App without a public web route or published port.
Use its internal HTTP port and add `--service web` for a Compose service
named web. Disconnect an existing all-ports membership in Hearth first.

```sh
kiln tunnels list
kiln info <tunnel-id>
kiln tunnel connect <tunnel-id> <app-id> --https notes.kiln --port 3000
kiln tunnel trust
kiln tunnel check notes.kiln
```

Run the last two commands on the device that will browse the App. Each
Hearth has one root for all its users, tunnels and private suffixes. Trust
it once per device. Adding a TLD to the same tunnel and giving a service
an alias under **Connected** reuses its gateway, login and device trust.
Each tailnet still needs its own access, DNS and subnet routes.

A tunnel created by a Relay Creator needs platform admin approval before
Hearth can issue HTTPS certificates. Ask the admin to review its TLDs on
**Tunnel → Info → Approve private HTTPS**. Raw connections work without
approval. Device trust is a separate step.

Sign-in and connect can offer setup at a terminal. Verify the SHA-256
fingerprint with the administrator. This root can certify any HTTPS site.
Only install it if you trust the operator. Never approve for someone else
without their permission. Upgrading from tunnel-specific roots requires
one new approval. Remove old roots after verifying the new setup.

For phones, use `kiln tunnel trust --links --json`. Share `hearth`
(**Tunnels → Device setup**), `root.fingerprint` and the right download
from `root.links.apple` or `root.links.android`. The links require a signed-in
viewer of the selected tunnel. Pass its ID before `--links` if the recipient
can only access certain tunnels. `root.tunnelId` selects that Info page
(`root.links.hearth`), while `root.id` identifies the Hearth CA. If `root`
is null, check tunnel visibility and connect the first HTTPS App. No
credentials travel in these URLs. The command skips the local trust store.

- iPhone or iPad · Open the Apple profile in Safari, install it in Settings
  and enable full trust under General → About → Certificate Trust Settings.
- Android · Download the certificate. In Settings, search for Install a
  certificate, choose CA certificate and select the file.

Verify from the phone on the tailnet. An agent’s own trust check only
tests the device running the command.

Use `kiln tunnel trust --check` for a read-only check (exit 1 if the root
is missing or denied). Kiln respects explicit denial. Review a `denied`
root in Keychain Access. JSON and non-interactive commands never install
certificates.
If a name resolves but times out, check subnet route acceptance on the client.
For one request without installing a root, use
`kiln tunnel trust --pem > tunnel.crt`, then
`curl --cacert tunnel.crt https://notes.kiln`. Verify the response body.
Check existing public routes and ports separately. Connecting a tunnel
leaves them unchanged.

## Moving an existing App

### Prepare the database

Test the App's database client with the target engine version before
cutover. For example, an older PHP client can fail to sign in or read the
default collation of a newer MySQL or MariaDB release. Test an actual
connection and a query with the same client the App will use.

For MySQL or MariaDB, make a single-database dump. For example, run
`mysqldump --single-transaction shop > shop.sql` on the source and
`kiln database import <database-id> shop.sql` for the destination.

- The import runs as the destination database's own user. Look for
  `CREATE DATABASE` or `USE` statements in existing exports, especially
  multi-database dumps. They can require extra privileges or select a
  different database. Re-export just the intended database if possible.
- Kiln leaves existing data in place. The dump can still drop or overwrite
  tables. Back up a populated database before importing. If the import
  fails, check what ran before trying again.

### Pass secrets through a file

Use `kiln app env set <app-id> --file - < secrets.env`. The file can use
Windows or Unix line endings. Kiln ignores blank lines and whole-line
comments, trims surrounding whitespace and removes matching outer quotes.
It keeps `#`, `$` and backslashes inside values literally.

```dotenv
# Both variables get the same value.
FIRST=a#b$c\d
SECOND="a#b$c\d"
```

Kiln does no shell expansion when reading the file. Keep comments on
their own lines. For a name set more than once, the last assignment wins.
Command-line assignments override the file and can appear in shell history.

### Check deployment progress

Use `kiln info <app-id>` to check the deployment after creation. If a
deployment is queued, `kiln deploy <app-id>` updates that request. Both
requests can produce a single build. If a deployment is already running,
it finishes before the latest waiting request runs.

---

Run `kiln help` for the complete command reference.

Fork maintainers can find [distribution publishing instructions](../../docs/forking.md).
