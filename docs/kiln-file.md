# The Kiln file

A Kiln file is an App's settings, kept in the repository it deploys:
`kiln.yaml`, `kiln.yml` or `kiln.json`, at the repository's top. A
repository has one; one with two is refused, and says which.

It says what Hearth's pages for an App say, in their terms, and nothing
they can't. Each part is the same setting a person saves by hand, checked by
the same rules, so a file and a person can do the same things and are
refused the same things. It is not a [Brick](../apps/bricks/docs/brick-v2.md):
a Brick is a recipe to install from, with questions to ask, and a Kiln file
asks nothing.

The format is defined in
[`packages/contracts/src/kiln-file.ts`](../packages/contracts/src/kiln-file.ts).

## An example

```yaml
format: kiln.file/v1
alias: shop
build: { type: dockerfile, path: Dockerfile }
command: npm start
healthcheck: { command: wget -qO- localhost:3000/health }
databases:
  main: { brick: mysql, alias: shop-db, inputs: { version: "8.4" } }
environment:
  LOG_LEVEL: info
  WORKERS: 4
  APP_URL: "{{ self.url }}"
  DB_HOST: "{{ main.host }}"
  DB_PORT: "{{ main.port }}"
  DB_NAME: "{{ main.database }}"
  DB_USER: "{{ main.username }}"
  DB_PASS: "{{ main.password }}"
  API_KEY: "{{ var.API_KEY }}"
ports:
  - { containerPort: 2525, hostPort: 25 }
mounts:
  - { path: /app/uploads, volume: uploads }
  - { path: /etc/app/config.json, file: deploy/config.json }
  - { path: /etc/app/flags, content: "beta=true\n" }
  - { path: /var/run/docker.sock, host: /var/run/docker.sock, readOnly: true }
limits: { memory: 1G, cpu: 2 }
routes:
  - hostname: acme.com
    targetPort: 3000
    www: redirect
    proxied: true
    primary: true
```

Give the App and its database recognizable [aliases](shared-variables.md#instance-aliases)
such as `shop` and `shop-db`. Within this file, reference the database by
its key `main`. Kiln fills in `DB_PASS` from the selected database and
`APP_URL` from the primary route. Choose a saved variable for `API_KEY`
during setup or pass `--shared-variable API_KEY=<variable-id>` to
`kiln apps create`. The secret stays out of the repository.

## What it sets

It starts by saying which format it is written in, `format: kiln.file/v1`,
as a Brick says its own, so the format can change without what an older
file means changing with it. One that doesn't say, or says a version Kiln
doesn't read, is refused.

Every other part but `build` can be left out. A file sets what it says and
nothing else: a part it leaves out is its owner's, to set in Hearth.

| Part          | The setting in Hearth                |                                           |
| ------------- | ------------------------------------ | ----------------------------------------- |
| `tags`        | Tags for the App at creation        | A list of names, as on each database     |
| `alias`       | Suggested alias for the new App      | Override with `--alias` at creation       |
| `build`       | The source's build file              | `type`: `dockerfile` or `compose`; `path` |
| `command`     | Start command                        | For a Dockerfile                          |
| `healthcheck` | Health check                         | For a Dockerfile: see [Health](health.md) |
| `environment` | A mapping or a block of `.env` text  | Other variables are its owner's           |
| `ports`       | Published ports                      | For a Dockerfile                          |
| `mounts`      | Volumes, files and paths on the node | See below                                 |
| `limits`      | Memory and CPU                       | See below                                 |
| `routes`      | Web routes                           | See below                                 |
| `databases`   | Databases it is connected to         | See below                                 |
| `connect`     | Database templates in existing files | Prefer references in `environment`        |

Platform administrators can add `tags: [production, nightly]` to the App
or a `databases.<key>` entry. Each list accepts up to 64 names, each 1–48
characters long. Kiln creates missing tags and reuses names regardless of
case. A database selected for reuse keeps its tags unchanged. A new one also
gets its Brick’s default tags. Like `alias`, these are setup values. Later
commits leave tags alone, so a repository push cannot enroll an instance
in a schedule or grant a variable scope.

A Compose file says how each of its services starts, is checked and is
published, as Hearth's pages leave those to it, so a file that builds one
is refused `command`, `healthcheck` and `ports`. A service's
[health check](health.md) can still be replaced in Hearth.

Use references for credentials, shared settings and values that can change
between deployments. Keep literal secrets in Hearth. A file can set up to
1,024 variables, including database variables. Each variable can appear
only once. A reference occupies the entire value and expands once. Quote
it in a YAML mapping or use it directly in a block of `.env` text.

### Using the Developer view

Copy the lines from **Environment → Developer** into a YAML block. Keep
literal secrets out of the repository.

```yaml
format: kiln.file/v1
alias: stats
build: { type: dockerfile, path: Dockerfile }
databases:
  main: { brick: mysql, alias: pinewood-mysql }
environment: |
  LOG_LEVEL=info
  INSTANCE={{ self.id }}
  PROXY={{ velocity.host }}
  DB_HOST={{ main.host }}
  DB_PORT={{ main.port }}
  DB_PASS={{ main.password }}
  NETWORK_NAME={{ var.NETWORK_NAME }}
```

During setup, select an existing database for `main` or let Kiln create
one. The App keeps that choice by instance ID. A new database gets the
alias `pinewood-mysql` and the App defaults to `stats`. Other Apps can
use `{{ pinewood-mysql.host }}` once their owners approve the source.

`velocity.host` asks for an existing instance. Choose it in Hearth during
initialization or setup. Following the repository keeps that ID and checks
the App owner's access at deploy time. A new field on an existing source
needs approval before deployment, even when the alias has a single match.
See [Built-in references](shared-variables.md#built-in-references) for
the available fields.
With `kiln apps create`, use `--bind PROXY=velocity.host@a1b2c3d4e5f6`
and `--shared-variable NETWORK_NAME=<variable-id>` to supply these choices.
Repeat the flags for additional fields.

`var.NETWORK_NAME` requests an input you assign to the App. Choose its
Personal, group or Relay source in **Environment variables** during setup.
Even if a Personal variable has the same name, you must select it for
this App. A later commit can reuse a granted input. Add any new input
in **Environment → Variables** before deployment. A missing input stops
deployment.

For an App with a web route, use `SITE_URL={{ self.url }}` for the full
HTTPS URL or `SITE_HOST={{ self.domain }}` for just the primary hostname.
Kiln resolves both on each deployment. Declare the route in `routes`
if the App needs it on its first deployment.

### Upgrading existing followed Apps

Older installs may lack the approved database fields in Hearth. Changing
the repository alone cannot grant them. Before deploying, back up the
App record and check its `kiln_file` JSON. In `databaseFields`, map each
existing database ID from `databases` to the fields the owner approved
in the previous recipe. For example, a recipe that used only the host
and password would have `"databaseFields":{"a1b2c3d4e5f6":["host","password"]}`.
Use the connection field names (`name` for the database name and
`connection` for the URL). Keep the other settings intact. Review any
new fields separately. The next successful apply saves the current grants.

### Ports

Each is a published port as Hearth's Network page adds one:
`{ containerPort, hostPort, protocol }`, with `protocol` `tcp` unless it says
`udp`.

### Mounts

Each is a mount as the Add Volume dialog adds one: where it is mounted
(`path`), whether it is `readOnly`, and one thing to mount.

| Entry                                | Mounts                                    | `readOnly` unless it says |
| ------------------------------------ | ----------------------------------------- | ------------------------- |
| `{ path, volume: uploads }`          | A volume of its App's, known by that name | `false`                   |
| `{ path, file: deploy/config.json }` | A file in the repository                  | `true`                    |
| `{ path, content: "…" }`             | A file written in the Kiln file           | `true`                    |
| `{ path, host: /srv/media }`         | A path on the node                        | `false`                   |

A volume is its name. The same name is the same volume, with what it
holds, wherever it is mounted: changing a volume's `path` moves where it is
mounted and nothing else. Another name is another volume.

A file from the repository is UTF-8 text of at most 100 KB, as one typed
into Hearth is. A Compose project's mounts name the `service` they are mounted in, or
none for every service.

### Rendering a configuration file

Add `template: true` to a `file` or `content` mount to substitute the App's
environment at deployment. For example, use the database connection from
the example above and add a [shared variable](shared-variables.md) as
`NETWORK_NAME` when adding the App.

```yaml
mounts:
  - path: /etc/app/stats.conf
    file: deploy/stats.conf
    template: true
```

In `deploy/stats.conf` write the local environment names.

```ini
network={{ env.NETWORK_NAME }}
host={{ env.DB_HOST }}
port={{ env.DB_PORT }}
```

Hearth substitutes each reference once, literally, before sending the
configuration to the Relay. Choose quoting suitable for the file format.
An unset name or an oversized result stops the deployment. A plain mount
keeps its contents unchanged. The repository keeps the template. Anyone
who can read the mounted file can read the rendered values.

### Limits

`limits` are memory and CPU: `{ memory: 512M, cpu: 1.5 }` for a Dockerfile's
one container, and for a Compose project each service's, under `services`.
A field it leaves out is its owner's.

### Routes

Each is a web route as the Add Route dialog saves one, by the same fields:

| Field           |                                                 | Left out         |
| --------------- | ----------------------------------------------- | ---------------- |
| `hostname`      | The domain                                      | Required         |
| `targetPort`    | The port it goes to                             | Required         |
| `service`       | The Compose service it goes to                  | For Compose only |
| `path`          | A path under the domain                         | None             |
| `www`           | `none`, `redirect` or `serve`, for its www twin | `none`           |
| `httpsRedirect` | Whether plain HTTP redirects to HTTPS           | `true`           |
| `compress`      | Whether Kiln's Traefik compresses it            | `true`           |
| `stripPrefix`   | Whether its path is stripped                    | `true`           |
| `name`          | A label                                         | None             |
| `redirect`      | `{ to, permanent?, preservePath? }`, see below  | None             |
| `proxied`       | The dialog's "Proxy through Cloudflare"         | `false`          |
| `primary`       | Whether it is the App's primary address         | `false`          |

They are checked by the rules a save from that dialog is, and saved the
same way, so what the dialog would refuse a file is refused for when it is
read: `www: redirect` on `acme.com` takes `www.acme.com` too, so a second
route for that name is refused. A route that redirects has no port: it
sends people to `to` (an `http` or `https` URL), with a 301 unless
`permanent: false` says 302, and with the request's path and query kept
unless `preservePath: false`.

`proxied` is the dialog's switch, for every name of the route, its www name
too. Cloudflare's proxy is a name's, so two routes of one name that say
different things are refused. It does nothing for a domain whose DNS Kiln doesn't manage, as the
switch is off for one. `primary` is the star on the Network page: one route
at most has it, and never one that redirects. A file that names none leaves
the App's primary address its owner's to choose.

### Databases

Each key under `databases` identifies a database for this App. Keep the
key stable even if the database's name or alias changes.
Keys and aliases start with a lowercase letter and can contain lowercase
letters, digits and dashes, up to 32 characters. Kiln reserves `var`, `env`
and the [built-in reference names](shared-variables.md#built-in-references).

| Field          |                                                         | Left out        |
| -------------- | ------------------------------------------------------- | --------------- |
| `brick`        | One of Kiln's database Bricks: `mysql`, `postgres`, ... | Required        |
| `alias`        | Reference name for a newly created database             | The key         |
| `inputs`       | That Brick's answers, such as its `version`             | Its defaults    |
| `databaseName` | The database's name inside it                           | `kiln_<its ID>` |
| `username`     | Its login's name                                        | `kiln_<random>` |

An existing database keeps its alias. In `environment`, use the key from
this file for each field the App needs. A followed file resolves these
references on every deployment, so a rotated password takes effect on the
next deploy.

| Reference             | Value                                          |
| --------------------- | ---------------------------------------------- |
| `{{ main.host }}`     | Address on the Relay, `database-<id>`           |
| `{{ main.port }}`     | Listening port                                 |
| `{{ main.database }}` | Database name inside the engine                |
| `{{ main.username }}` | Login name                                     |
| `{{ main.password }}` | Login password                                 |
| `{{ main.url }}`      | Connection URL for this engine                 |

Existing files can still use `connect`. To migrate a single field, move
the variable from `connect.main` to `environment` and prefix the field with
`main.`. Use `main.database` for the old `name` field and `main.url` for
`connection`. Keep templates that combine multiple fields in `connect`.

Making the App, whoever adds it chooses, for each database the file names,
a new one, or one already on its Relay of the same engine. A new one is
made from its Brick, with its `inputs`, `databaseName` and `username`,
before the App, and is named as its App is when it is the only one made
then, and as its App and its key otherwise, with the first number free
after a name another database on the Relay has. That name is its owner's to
change. Making one takes `database.create`; using one already there takes
its `database.network.write` and `database.credentials.read`, as choosing a
database for a new App by hand does. A followed file keeps each database to
its `inputs`, so one chosen for it must have been made with them.

When two Apps follow different files and share a database, keep the
database's `inputs.version` in both files aligned with the installed
version. For an upgrade, back up the database and change the version on
its own page. Update both repositories before deploying either App again.
An App's file cannot upgrade a database while other instances use it,
and an old version in either file can block that App's next deployment.

Hearth asks too whether to keep the App and the databases made with it in a
group, named as the App is: they are, unless that is turned off. The
choice is Hearth's and the file never says it: a group is how its owner
keeps instances, and the file would put back what they moved.

## Initialized, or followed

Whoever adds an App from a repository with a Kiln file chooses, in Hearth:

- **Initialize.** The file sets the App up, and is never read again. Every
  setting is its owner's to change in Hearth from then on.
- **Follow.** Every commit the App deploys is read again, before anything
  is sent to its Relay, and what the file says is the App's.

The CLI asks the same of whoever creates the App with it, as
`--kiln-file follow` or `--kiln-file init`.

The choice is Hearth's and never the file's, so a repository can't make
itself followed. An App that deploys from a repository can start following
the file there later, and one that follows can stop: it stays as it is, and
every setting is its owner's again.

Either way the file is read at the branch's newest commit, a volume it
names is made for the App, called after the App and the name, and its
repository is saved. The CLI's `--no-deploy` skips the first deployment
so secrets can be set and databases seeded. Later pushes can still deploy
the App unless `--no-auto-deploy` is also set. Initialized, its routes are
its owner's like any other.

### What a followed file holds

The file holds what it sets and nothing else. A change in Hearth to
something it set is refused, and says where to change it:

| The file sets            | In Hearth                                          |
| ------------------------ | -------------------------------------------------- |
| A variable               | That line of the environment; other lines are free |
| `command`, `healthcheck` | The start command and health check, each when set  |
| A mount                  | That mount, whole; other mounts are free           |
| A published port         | That port; other ports are free                    |
| A route                  | That route, whole; other routes are free           |
| A route's `primary`      | The App's primary address, a tunnel name included  |
| A limit                  | That field of that service                         |
| `build`                  | The source's build file; its branch stays free     |
| Anything                 | That it deploys from a repository at all           |

What it sets that its owner had set themselves becomes the file's. What it
doesn't say stays as its owner has it: an App with a start command of its
own keeps it when it follows a file that names none.

### What a commit may change

| A commit                           | Then                                                   |
| ---------------------------------- | ------------------------------------------------------ |
| Adds or changes anything above     | It is applied, then the commit deploys                 |
| Removes a variable, mount or port  | It is removed                                          |
| Moves a volume to another `path`   | The same volume is mounted there, with what it holds   |
| Removes a volume's mount           | It is unmounted; the volume stays, with what it holds  |
| Removes `command` or `healthcheck` | The App goes back to its image's own                   |
| Removes a limit                    | It stays as it last was, its owner's to change         |
| Adds a field on a bound database   | Grant it in Environment before deployment              |
| Adds a database                    | It is made and connected, then the commit deploys      |
| Removes a database                 | Once the commit deploys, it is disconnected and kept   |
| Renames a database's key           | The old one is disconnected and a new one is made      |
| Gives a database another `brick`   | The deployment fails: give the new one another key     |
| Raises a database's `version`      | It deploys again on that version, then the commit does |
| Lowers a database's `version`      | The deployment fails, and the database stays as it is  |
| Changes a database's other inputs  | The deployment fails: they are what it was made with   |
| Can't be read or applied           | The deployment fails, and the App stays as it was      |
| Has no Kiln file                   | The deployment fails: put it back, or stop following   |

A file never deletes a volume or a database, or what either holds.

A database a commit adds is made as its App's owner, which takes
`database.create`, and named after the App and its key, as "Shop cache". The
deployment waits for it to be made before its App joins its network, up to
10 minutes, and fails if it isn't by then. A database the App was bound to
that has since been deleted is made again. Each deployment copies every
database's login into its App again, which takes its
`database.credentials.read` of the App's owner. Removing one takes its
`database.network.write`. The App stays connected to it until a deployment
of a commit without it succeeds, since what it still runs may use it, and
then it is disconnected, unless another key still names it. A commit that
names it again before then, as a revert, keeps the same database. An App that starts following a file has the
databases it names made by its first deployment. A database made by a
deployment isn't put in a group.

A database moves to a newer `version` as its Brick's update does: the
revision its catalog has now, which offers that version, is installed with
the new answer, and its container is replaced over the same data, with
the same login. It takes the database's `instance.deploy` of the App's
owner. A database other instances are connected to as well isn't one
App's file's to move: the deployment fails, and its owner moves it from its
own page. A `version` is the engine image's tag, any the image publishes,
like `8.4` or `17-alpine`. Between numbered tags, whatever variant each
names, nothing goes back to an older release, which may not open the data a
newer one wrote, and a Postgres database keeps its major version: its data
moves to another only through `pg_upgrade`. For that, make a new database
under another key and move the data to it. A tag that names no release, like
`lts`, is its owner's call, and Kiln doesn't check it. Back up a database
before moving it: a release that changes its data on start can't be
undone but by a restore.

Its routes are saved before its settings, since they are what another App
or someone's DNS can refuse. A route the file set is marked as the file's
where it is kept, so one a deployment added before failing is taken away by
the next that no longer says it, and a route its owner added is never the
file's to take. A route of theirs that the file comes to say becomes the
file's. Stopping leaves every route where it is, its owner's.

A deployment that fails after its settings are saved leaves the App running
what it ran with the new settings saved: deploying again tries it again.
While a followed App deploys, a change to its settings by hand waits for
the deployment, which holds them, and its routes, to apply the file.

### Whose it acts as

A followed file acts as the App's owner, and is held to what setting each
thing by hand takes of them, at every deployment:

- `app.manage` on its Relay, since owning an App isn't configuring it;
- `instance.limits.write` when it changes a limit;
- `instance.network.write` when it says a route;
- `relay.files.write` when it mounts a path on the node.

An App with no owner, or whose owner can no longer act or may not do what
the file says, fails its deployments, saying so, until that is put right or
it stops following. So only an App's owner, or an administrator, has it
follow its file. Making an App from one takes the same of whoever adds it,
and `app.create`.

Whose pushes deploy at all is the source's to say: see
[Trusted accounts](app-deployments.md#trusted-accounts). A push that is
skipped changes no setting.
