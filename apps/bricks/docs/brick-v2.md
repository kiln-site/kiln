# `kiln.brick/v2`

A Brick is a YAML document that tells Kiln how to run something: a game
server, a database, an App, or a group of them. It is one of three separate
things:

- **The Brick** is the recipe. It lives in a catalog, or in a repository.
- **The source** is where a Brick's files come from: nothing (an image), a
  Git repository, or an upload. It is chosen at install and is never written
  in the recipe, so one Dockerfile Brick serves every repository.
- **The Kiln file** isn't a Brick. It is an App's settings, kept in the
  repository it deploys: see [The Kiln file](../../../docs/kiln-file.md).

The format is defined once, in
[`packages/contracts/src/brick-recipe.ts`](../../../packages/contracts/src/brick-recipe.ts).
[`schema/brick-v2.schema.json`](../schema/brick-v2.schema.json) is generated
from it for editors. The [official index](../index.yml) lists the available revisions.

## What Kiln runs today

The format describes every kind. Kiln reads them in stages.

| Part                             | Status                                                                                                                |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Game server Bricks from an image | Run                                                                                                                   |
| `type: minecraft`                | Run                                                                                                                   |
| Database Bricks of a known type  | Run from Kiln's own catalog, on that type's image                                                                     |
| A database's `connection`        | Defined here; Kiln builds a type's URL itself                                                                         |
| A database Brick with no type    | Defined here; not installable yet                                                                                     |
| Tunnel Bricks of a known type    | Run from Kiln's own catalog, on that type's images                                                                    |
| App Bricks                       | Run from any catalog: what they deploy, how they start, their variables, one web port and the ports they publish      |
| Group Bricks                     | Run from any catalog: Kiln's own databases, and Apps connected to them that run an image or a file the recipe carries |
| `dockerfile` and `compose`       | Run for Apps: written in the Brick, kept beside its recipe (`file`), or from `path` in a source                       |
| `ready` by command               | Run for databases, and for Apps from an image or a Dockerfile; game servers use logs                                  |
| `ready` by HTTP                  | Defined here; nothing runs it yet                                                                                     |
| Ports that aren't `public`       | Defined here; not for game servers                                                                                    |
| A raster icon                    | Defined here; SVG marks are shown                                                                                     |
| `settings`                       | Reserved; refused until it is defined                                                                                 |

A Relay refuses a Brick that uses a part it doesn't run yet, and says which.
Those parts are provisional (see the rules below).

## Rules of the format

- Unknown fields are errors, so a typo can't quietly change a deployment.
- Reading a Brick never changes it: no field is filled in with a default.
  Where a field has one, it is written below.
- A template that names nothing is an error.
- Semantics never change within a format once Kiln runs them. What Kiln
  doesn't run yet is provisional: an App, a group, a database with no type,
  and the parts only they use may still change, until the first
  implementation of each proves it. Game server Bricks and typed database
  Bricks are settled, except a database's `connection`, which nothing reads
  yet.

## An example

```yaml
format: kiln.brick/v2
kind: game-server
type: minecraft
metadata:
  id: paper
  name: Paper
  summary: Fast, plugin-compatible Minecraft server for most projects.
  author: Kiln
  icon: ../icons/paper.svg
inputs:
  - key: version
    label: Minecraft version
    type: text
    default: "26.2"
  - key: java_version
    label: Java version
    type: select
    options: ["17", "21", "25"]
    default: "21"
    suggest:
      - { when: version, from: "26.1", value: "25" }
deploy:
  type: image
  image: "ghcr.io/kiln-site/bricks-java:{{ java_version }}"
  env: { KILN_VERSION: "{{ version }}" }
  memory: 2G
  volumes: [/server]
  ports:
    - { name: game, port: 25565 }
  ready:
    log: [")! For help, type "]
game-server:
  game: Minecraft
  stop: [stop]
```

## Top level

| Field         |               |                                                        |
| ------------- | ------------- | ------------------------------------------------------ |
| `format`      | required      | `kiln.brick/v2`                                        |
| `kind`        | required      | `game-server`, `database`, `app`, `tunnel` or `group`  |
| `type`        |               | Within a kind; see [Kinds and types](#kinds-and-types) |
| `metadata`    | required      | Who it is                                              |
| `tags`        |               | Instance tags to add at installation                   |
| `inputs`      |               | The install form, in order                             |
| `deploy`      | all but group | How it runs                                            |
| `game-server` | game servers  | What only a game server has                            |
| `database`    | databases     | What only a database has                               |
| `tunnel`      | tunnels       | What only a tunnel has                                 |
| `minecraft`   | by type       | Which of the type's extras it uses                     |
| `group`       | groups        | Its members                                            |

## Instance tags

Kiln applies default tags for platform administrators. Other installers
get a warning and the instances are created without tags. Put `tags` at
the top level. A group adds those tags to every instance it creates. Each
member can also specify its own tags, including when it references another
Brick. Kiln combines those names with the referenced Brick’s defaults.

```yaml
tags: [production]
group:
  members:
    main:
      brick: mysql
      tags: [nightly]
```

Kiln reuses names regardless of case and creates missing tags. Each list
can have up to 64 names of 1–48 characters. Start with a letter or digit.
Spaces, dots, dashes, underscores and colons are also allowed after it.
Updating a Brick leaves installed instances’ tags alone.

## Metadata

| Field       |          |                                                                     |
| ----------- | -------- | ------------------------------------------------------------------- |
| `id`        | required | Lowercase letters, numbers, dots and dashes. Unique in its catalog. |
| `name`      | required |                                                                     |
| `revision`  |          | A whole number, 1 without it. See below.                            |
| `summary`   | required | One line for the catalog.                                           |
| `author`    | required |                                                                     |
| `icon`      |          | A path beside the recipe, or an `https://` link.                    |
| `color`     |          | `#rrggbb`. Kiln derives one from the ID without it.                 |
| `keywords`  |          | For catalog search and categories.                                  |
| `links`     |          | `homepage`, `source`, `docs`, `support`.                            |
| `platforms` |          | `amd64`, `arm64`. Any, without it.                                  |

Use `metadata.keywords` for catalog search. Older recipes’ `metadata.tags`
stay searchable and never assign instance tags.

`revision` says which version of the recipe this is. Its author raises it
when a change is one that instances already installed from the Brick should
be offered: a new image, a variable, a changed port. A change that only
matters to new installs, such as a summary or an icon, leaves it alone. It
isn't the version of what the Brick runs, which is usually an input. A
revision is published once: raise it again rather than change what one
already published deploys. See
[Instance updates](../../../docs/instance-updates.md#brick-revisions) for
how an installed instance takes one.

An SVG icon is a single-colour mark: a transparent, square canvas with one
foreground colour and no text, rendered as a mask in `color`. It must be at
most 64 KiB, declare a square `viewBox`, and contain no scripts, event
handlers, external resources, animation or embedded HTML. A PNG, WebP or
JPEG icon is a full image, shown as it is. An icon that can't be read never
makes a Brick unavailable; Kiln shows a generic one.

## Inputs

Each input is one field of the install form. Its answer is available to
templates as `{{ key }}`. A recipe may have as many as it needs.

| Field       |          |                                                                             |
| ----------- | -------- | --------------------------------------------------------------------------- |
| `key`       | required | `snake_case`.                                                               |
| `label`     | required |                                                                             |
| `type`      | required | `text`, `number`, `boolean`, `select` or `secret`.                          |
| `help`      |          | A line under the field.                                                     |
| `default`   |          | Of the input's type; for a select, one of its options.                      |
| `optional`  |          | Inputs are required unless this is `true`.                                  |
| `advanced`  |          | Folds it under Advanced.                                                    |
| `options`   | `select` | The values to choose from, all of one type.                                 |
| `pattern`   |          | A regular expression an answer that is text must match.                     |
| `min`       |          | A number's lower bound, or a text's shortest length.                        |
| `max`       |          | A number's upper bound, or a text's longest length.                         |
| `sensitive` |          | Keeps what it holds out of what Kiln shows of a recipe. A secret always is. |
| `generate`  | `secret` | Kiln makes a strong random value when none is given.                        |
| `suggest`   |          | Defaults that follow another answer.                                        |
| `applies`   | Apps     | When a changed answer takes effect: `init` or `redeploy`.                   |
| `warning`   | Apps     | What to know before changing its answer after install.                      |

### Changing an answer after install

An App keeps its answers. **Configure** on its Info page shows the questions
it was installed with, and its owner can answer them again without detaching
it. `applies` says when a new answer takes effect:

| `applies`  |                                                                                              |
| ---------- | -------------------------------------------------------------------------------------------- |
| `init`     | Only the first time the App starts, so the answer is locked once it is installed.            |
| `redeploy` | On the App's next deployment. An answer the App reads each time it starts, like a log level. |

Without it, a `secret` or `sensitive` input is `init` and any other is
`redeploy`. So mark an input `init` when its App ignores a new value, such as
the name of the account it makes on its first start. Mark a secret `redeploy`
when replacing it is safe, such as an access token. Leave out one that would
make saved data unreadable or that the App keeps in its own database.

```yaml
inputs:
  - key: admin_name
    label: First account name
    type: text
    applies: init
  - key: access_token
    label: Access token
    type: secret
    generate: true
    applies: redeploy
  - key: keep_days
    label: Days to keep
    type: number
    min: 1
    default: 30
    warning: Lowering it permanently deletes the data past the new limit.
```

`warning` is shown once someone changes the answer there. A saved secret is
never shown; it can only be replaced.

Some answers are locked whatever `applies` says: a `destination`, since the
App's data is there; one a port uses; and in a group, one that a database,
another App or a connection uses.

Only an App or a group's inputs take these two fields. A game server's answers
are all changed on its Startup page. Kiln builds from before these fields
refuse a recipe that has one, so it needs `metadata.minKilnVersion`.

### App storage

A required text input with `destination: s3` lets the installer select a
saved App destination on the Relay. Name its input key in
`deploy.destination`. Set `requiresWrite: true` on the input when the
App must write, as Loki and Tempo do. Otherwise the installer can also
choose a read-only connection to existing storage.

Hearth allocates new storage by default. The answer identifies a
destination and optionally existing storage. Do not use the answer as
a path or put credentials in it. The App receives a local S3 key and
secret, region, endpoint and virtual bucket. See
[Observability](../../../docs/observability.md) for gateway limitations.

### Sensitive inputs

A `secret`, and any input marked `sensitive`, holds something that shouldn't
be shown. Its default, its options and the values its rules suggest are left
out wherever Kiln shows the recipe, and its answer is left out of error
messages. A text or number answer is masked in the form.

A select or a boolean is answered by choosing from what the form shows, so
its choices are visible to whoever is installing the Brick. Mark one
sensitive to keep it out of previews, not to hide it from that person.

### Suggest

A `suggest` rule makes an input's default follow another input's answer. It
replaces logic that used to be written into Kiln, such as which Java a
Minecraft version needs.

```yaml
suggest:
  - { when: version, from: "26.1", below: "27", value: "25" }
  - { when: version, from: "1.20", below: "1.22", value: "21" }
  - { when: version, matches: "^legacy-", value: "11" }
```

`when` names the other input, which can't be a secret Kiln generates: that
is made at install, after every answer is worked out. `from` and `below` compare its answer as a
version, by number (`1.9` is older than `1.17`), ignoring anything after the
numbers such as `-SNAPSHOT`. `matches` is a regular expression. A rule with
several conditions needs all of them.

An input's answer is worked out in this order:

1. What someone answered, as it is.
2. Otherwise the value of its first rule that applies.
3. Otherwise its `default`.
4. Otherwise nothing, which a required input refuses.

Inputs can follow each other in any order of the form, and through one
another: a tag can follow a channel and an image follow the tag. They can't
follow each other in a circle. When an
answer changes in Hearth, everything that follows it is worked out again,
which replaces a value chosen there earlier. Someone can then choose another
value, and it stands.

A value a rule asks for that the input doesn't allow is refused, with what
asked for it, in Hearth before the form is sent and again by the Relay. It
is never swapped for the default: a Minecraft release that needs a Java this
Brick doesn't offer fails at install, not after it starts.

## Instance aliases

Give a Brick a default alias alongside its kind.

```yaml
kind: game-server
alias: velocity
```

An App Brick can request a field in `deploy.env`, for example
`PROXY_HOST: "{{ velocity.host }}"`. Choose the game server when installing
the App. A person installing another copy can override its alias in Hearth
or with `--alias` in the CLI. Aliases can repeat.

For a group, use a member's key inside the recipe. With
`store: { brick: mysql, alias: stats-db }`, an App member can use
`DB_HOST: "{{ store.host }}"`. Changing the database's alias outside the
group leaves the recipe intact. The existing `connect` format also works
for composed strings. See [Shared variables](../../../docs/shared-variables.md).

## Templates

A deployment's `image`, `runtime`, `env` and `memory`, the `database`
section, and a group member's `connect` can use `{{ name }}`:

|                                                 |                                        |
| ----------------------------------------------- | -------------------------------------- |
| `{{ <input key> }}`                             | An answer                              |
| `{{ brick.id }}`, `{{ brick.name }}`            | The Brick's own                        |
| `{{ self.database }}`, `.username`, `.password` | A database Brick: the login Kiln makes |
| `{{ self.host }}`, `{{ self.port }}`            | A database Brick: where it is reached  |
| `{{ connection }}`, `host`, `port`, `name`, …   | In `connect`: the member connected to  |

Templates are literal replacement: no expressions, escaping or shell. A
command, an entrypoint, and a Dockerfile or Compose file written in the Brick
are passed on as they are.

## Deploy

`deploy.type` is one of:

| Type         | Runs                                                                                                    | Needs a source   |
| ------------ | ------------------------------------------------------------------------------------------------------- | ---------------- |
| `image`      | `image`, a Docker image                                                                                 | No               |
| `dockerfile` | A build of `dockerfile` (written in the Brick), of `file` beside the recipe, or of `path` in the source | Only with `path` |
| `compose`    | `compose` (written in the Brick), `file` beside the recipe, or the file at `path` in the source         | Only with `path` |

Every type takes:

| Field    |                                                                        |
| -------- | ---------------------------------------------------------------------- |
| `env`    | Environment variables. Values take templates.                          |
| `ports`  | What it listens on. The first is the one Hearth shows.                 |
| `ready`  | When it counts as started.                                             |
| `memory` | A starting memory limit, like `512M` or `2G`. Hearth's own limit wins. |

`image` and `dockerfile` also take:

| Field              |                                                               |
| ------------------ | ------------------------------------------------------------- |
| `volumes`          | Paths kept across restarts. The first is the one Files opens. |
| `runtime`          | What it runs on, shown beside the instance, like `Java 21`.   |
| `user`             | A numeric `user` or `user:group` to run as.                   |
| `command`          | Replaces the image's command, one argument per entry.         |
| `entrypoint`       | Replaces the image's entrypoint.                              |
| `workingDirectory` | An absolute path.                                             |
| `stopSignal`       | Like `SIGINT`.                                                |
| `pids`             | How many processes it may run. 512 without it.                |

`compose` also takes `service`, the one whose console and logs open first;
its ports name their `service` too.

`memory` must fit everything the container runs. The official Java Ember
sizes its heap as a share of the container's limit, so extra JVM flags go in
a `java_args` input mapped to `KILN_JAVA_ARGS`, and the official Bricks refuse
flags that would set the heap or the start command themselves.

### Ports

`{ name, port, protocol, expose, host, service }`. `protocol` is `tcp`
(default), `udp` or `both`. `port` is a number, or one number input's answer
as `{{ key }}`. `expose` is how it is reached:

|           |                                                              |
| --------- | ------------------------------------------------------------ |
| `public`  | A port on the Relay. Default for game servers.               |
| `http`    | An HTTPS domain through the Relay's proxy. Default for Apps. |
| `private` | Only from instances connected to it. Default for databases.  |

Kiln picks the port on the Relay unless a public port names a fixed `host`;
a fixed port already in use is reported by Docker.

### Ready

|                            |                                                |
| -------------------------- | ---------------------------------------------- |
| `{ log: [...] }`           | The log shows any of these lines.              |
| `{ command: "..." }`       | The command succeeds in the container.         |
| `{ http: "/", port: web }` | A GET answers, on the named port or the first. |

A `log` line decides by itself: nothing else is checked once one is given.
Without `ready`, it is ready once its first port answers a TCP connection,
or for the `minecraft` type a status ping. A port that is UDP only can't be
asked, so a Brick with one needs a `log` line. A Docker health check in a
game server's image takes precedence.

An App is ready by a `command` only, which is its container's Docker health
check: Docker runs it in the container with the image's shell, so it can
only use what the image holds. It takes the place of a health check the
image has, since the Brick says it on purpose. It is checked every two
seconds while the App starts, so a deployment goes on as soon as it
passes, and a deployment waits ten minutes for that, as for any health
check. Once it has passed it is checked twice a minute, and three failures
in a row make the App unhealthy: it is shown as failed until the check
passes again, and nothing restarts it.
Without `ready`, an App is checked by its image's own health check, if it
has one. A Compose project says each service's in its own file.

## Kinds and types

A kind decides which foundation an instance gets and which section a Brick
has. A type, within a kind, unlocks extras Kiln implements in code. A Brick
with no type runs with the foundation and nothing more.

| Kind          | Its section                                  | Types       |
| ------------- | -------------------------------------------- | ----------- |
| `game-server` | `game-server`: `game`, `stop`, `srv`         | `minecraft` |
| `database`    | `database`: `connection`, `export`, `import` | See below   |
| `app`         | None                                         | None        |
| `tunnel`      | `tunnel`: `dns`                              | `tailscale` |
| `group`       | `group`: `members`                           | None        |

### Game servers

| Field  |                                                                                                                                 |
| ------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `game` | The game it runs, which groups servers. The Brick's name, without one.                                                          |
| `stop` | Console commands that stop it on purpose. Kiln uses them only to tell a requested stop from a crash, so it isn't started again. |
| `srv`  | Whether players can join by name through an SRV record.                                                                         |

`type: minecraft` puts the server behind the Relay's Minecraft entry point,
which publishes only its first port and gives it an SRV record. Without a
`ready` line, readiness is a Minecraft status ping. Its section says which extras the Brick uses:

| Field           |                                                                                                                             |
| --------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `latestVersion` | `velocity`: with no `version` answered at install, Kiln installs Velocity's newest release.                                 |
| `completion`    | `true` when its console completes a command it is asked about, as Paper's does. Kiln then offers completion in the console. |

### Databases

| Field        |          |                                                             |
| ------------ | -------- | ----------------------------------------------------------- |
| `connection` | required | The URL handed to whatever connects to it. Takes templates. |
| `export`     |          | A command that writes a dump to stdout.                     |
| `import`     |          | A command that reads a dump from stdin.                     |

A database's name, login, host and port are Kiln's to give, not answers:
its templates take them as `self.database`, `self.username`,
`self.password`, `self.host` and `self.port`, in `deploy.env`
and in `connection`.

A database listens on its first port, keeps its data in its first volume,
and is ready when its `ready` command succeeds.

| Type                           | What Kiln adds                                              |
| ------------------------------ | ----------------------------------------------------------- |
| `postgres`, `mysql`, `mariadb` | The table viewer, dumps and restores, and password rotation |
| `redis`, `valkey`              | Its login, as an ACL file in the data volume, and rotation  |

Kiln does those through the type's own image: its command-line tools,
which reach the engine on its usual port, and the variables it takes its
first login from. So a database of a type runs from that type's image and
no other, at whatever tag, and listens on that port:

| Type       | Image           | Port |
| ---------- | --------------- | ---- |
| `postgres` | `postgres`      | 5432 |
| `mysql`    | `mysql`         | 3306 |
| `mariadb`  | `mariadb`       | 3306 |
| `redis`    | `redis`         | 6379 |
| `valkey`   | `valkey/valkey` | 6379 |

Its environment sets the variables that image takes its first login from,
each to what Kiln supplies, because Kiln's dumps, restores and wipes read
them back inside the container:

| Type       | Variables                                                                                    |
| ---------- | -------------------------------------------------------------------------------------------- |
| `postgres` | `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD`                                          |
| `mysql`    | `MYSQL_DATABASE`, `MYSQL_USER`, `MYSQL_PASSWORD`, and `MYSQL_ROOT_PASSWORD` as a made secret |
| `mariadb`  | `MARIADB_DATABASE`, `MARIADB_USER`, `MARIADB_PASSWORD`, and `MARIADB_ROOT_PASSWORD` likewise |

The name, user and password are `{{ self.database }}`,
`{{ self.username }}` and `{{ self.password }}`; a root password is
a `secret` input with `generate: true` and no `default` or `suggest`, so
that it is always one Kiln made.

Redis and Valkey keep their data in `/data` and start with
`--aclfile /data/users.acl`, the users file Kiln writes their login to.

A typed database's connection URL is the one Kiln builds for its type;
`connection` is for a database with no type, and isn't read yet.

A type brings its own export and import. `export` and `import` are for a
database with no type, which has neither a viewer nor files; without
`export`, its backups copy the volume.

### Tunnels

A tunnel joins a Relay to a private network, so what runs there answers to
names on it. Its Brick pins the images of its two containers and says
nothing else: Kiln makes the rest of both, its login, routes, firewall and
DNS, for those images.

| Field       |          |                                                             |
| ----------- | -------- | ----------------------------------------------------------- |
| `dns.image` | required | The image of the container that answers its names, at a tag |

`deploy` is an `image` and nothing more: the tunnel's own container.
`type: tailscale` runs `tailscale/tailscale` as a subnet router and
`coredns/coredns` in its network, each at whatever tag the Brick pins, and
nothing else. A tunnel Brick asks nothing at install. Only Kiln's own
catalog's tunnel Bricks are offered and accepted, as its databases are.

```yaml
format: kiln.brick/v2
kind: tunnel
type: tailscale
metadata:
  id: tailscale
  name: Tailscale
  summary: Reach what runs on a Relay by name from anywhere on your tailnet.
  author: Kiln
deploy:
  type: image
  image: tailscale/tailscale:stable
tunnel:
  dns:
    image: coredns/coredns:1.14.7
```

### Apps

An App is installed from an App Brick, and Hearth keeps what it turns into:
the App's configuration. So far Kiln runs this much of an App Brick:

| `deploy.type` | What Kiln takes from it                                                                    |
| ------------- | ------------------------------------------------------------------------------------------ |
| `image`       | `image`, with its templates filled from the answers                                        |
| `dockerfile`  | `dockerfile`, written in the Brick, or `path`, the Dockerfile to build in the App's source |
| `compose`     | `compose`, written in the Brick, or `path`, the Compose file to run from the App's source  |

Every type takes `env`, with its templates filled from the answers: the
variables the Brick sets in the App's environment.

A file written in the Brick becomes the App's own Compose file or
Dockerfile when the Brick is installed, exactly as it is written: no
template is filled in it, so it stays a file that can be run and checked as
it stands, and no answer is ever kept in it. An answer reaches it through
`env`: a Compose file reads the App's variables as `${NAME}`, and a
container has them when it runs. A Dockerfile can't use one while it
builds.

```yaml
inputs:
  - { key: secret, label: App secret, type: secret, generate: true }
deploy:
  type: compose
  env:
    APP_SECRET: "{{ secret }}"
  compose: |
    services:
      web:
        image: ghcr.io/acme/site:2
        environment:
          APP_SECRET: ${APP_SECRET}
```

A Brick can keep that file beside its recipe instead, and name it with
`file`, relative to the recipe as its icon is:

```yaml
deploy:
  type: compose
  file: ./site.kiln.compose.yaml
```

A catalog reads the file when it loads the recipe, and the Brick is from
then on the one that has it written in it: everything above holds for it
the same. The file is whatever the recipe names; Kiln's own are called
`<brick>.kiln.compose.yaml`. It must be in its recipe's folder or below
it, so a catalog read at a commit reads the file at that commit too: one
somewhere else is refused, as is a redirect that leads elsewhere, and so
is one too long to be a Brick's.

An App made from such a Brick needs no source and deploys at once. The
file is the Brick's while the App follows it, as an image is: a revision
replaces it, and its owner can't edit it without detaching. A revision that
would change what the App deploys (an image where it had a Compose file), or
that stops or starts carrying the file, is refused: install it again to take
it.

Following such a Brick trusts its later revisions as much as the one that
was installed: a revision replaces the whole file, and so can change what
the App binds of its node, its network and where it keeps its data. A
Compose volume is known by its name in the file, so a revision that
renames one starts on an empty volume and leaves the old one where it was;
a Brick's author keeps the names.

The Brick carries that one file and nothing beside it. A Dockerfile that
copies files in, or a Compose file that builds an image or reads files
beside it, needs a source: give its `path` instead.

The source of a `path` is chosen when the Brick is installed: a repository
from a connected source, or a file written in Hearth. A `secret` input with
`generate: true` is made by Kiln once, when the Brick is installed, and kept
with the App's answers, so it is the same after every update.

Of `ports`, Kiln runs two kinds. One port may be where the App's website
answers, which is an App Brick's port unless it says another `expose`. A
new App gets an address under a vanity domain, when one applies, and its
first web route sends that address to the port, before its first
deployment. A `compose` Brick's web port names its `service`.

Any number may be `expose: public`: ports of its container published on
its Relay, for an App that is reached some other way than as a website. A
public port names its port on the Relay (`host`), since Kiln picks none for
an App yet, and `protocol: both` publishes it for TCP and UDP. Two that
would take the same port on the Relay are refused. They become the App's
published ports, which are its owner's to change from then on; a fixed
port already in use is reported by Docker when the App deploys. A Compose
project publishes its ports in its own file. The install form lists what
a Brick publishes before it is installed, since a published port is reached
without the proxy.

An input can answer a port (`port: "{{ port }}"`); an optional one left
blank means the App has no website there, or publishes nothing. Later
revisions leave an App's routes and its published ports alone, so a
revision that publishes other ports of its container than the App was
installed with is refused: install it again to take it.

`command` replaces the image's command for an `image` or a `dockerfile`,
one argument per entry, as written: no template is filled in it. An App
keeps it as one line of at most 4,000 characters once its arguments are
quoted, and a longer one, or an argument with a line break, is refused. It is the
App's start command, and the Brick's while the App follows it: a revision
changes it or goes back to the image's own, and its owner can't.

`volumes` are the folders of its container an App keeps, for an `image` or
a `dockerfile`; a Compose file declares its own. Installing the App makes a
Kiln volume for each, named after the App and the folder, and mounts it
there before the first deployment, so nothing the App writes is kept in a
container a deployment replaces. Each is a path a volume can be mounted at
(`/var/www/html`, never `/`, and no `:`), named once.

- They are ordinary Kiln volumes: no App's, so another App can mount one
  too, and deleting the App leaves them.
- While the App follows the Brick, each folder stays on a writable volume.
  Which volume is its owner's to say, so a site can be moved onto another
  one, and whatever else the App mounts is its owner's too.
- A revision keeps the folders the App was installed with. One that keeps
  others is refused: install it again to take it.
- A volume made for an App that then couldn't be made stays, empty, on its
  Relay's volumes; the same install tried again uses it.

An App Brick from an image or a Dockerfile may say `ready` by a command
(see [Ready](#ready)). While the App follows the Brick, that health check is
the Brick's: a revision changes it or takes it away, and its owner can't.

An App Brick that sets anything else (a second web port, a private port,
`ready` another way or for a Compose project, an entrypoint) is refused
until Kiln runs that part.

An App is installed from an App Brick of any catalog whoever installs it
sees: Kiln's own, one they added, or one published to everyone. Or from a
custom Brick: a recipe at an `https://` link of its own, in no catalog,
which only whoever saved it sees. Hearth reads it, with the file it carries
beside it, and an App made from it follows it as it would a catalog's.

Kiln's catalog has a generic Brick for each thing an App deploys:
`docker-image`, `dockerfile` and `compose`. An App made from one is its
owner's in every part and follows no Brick; an App that wasn't installed
from a Brick is read as the one for what it deploys. An App made from any
other Brick keeps which Brick and revision it came from, and its answers.
Those three are Kiln's by its catalog and not by their IDs: another
catalog's Brick by one of those IDs is followed like any other.

### Groups

A group makes several instances and keeps them together. It runs nothing
itself. Each member is another Brick, by its ID in the same catalog or by an
`https://` link, or a recipe written in place:

```yaml
format: kiln.brick/v2
kind: group
metadata:
  id: umami
  name: Umami
  summary: Privacy-focused web analytics.
  author: Kiln
inputs:
  - { key: secret, label: App secret, type: secret, generate: true }
group:
  members:
    database:
      brick: postgres
    web:
      kind: app
      deploy:
        type: image
        image: ghcr.io/umami-software/umami:postgresql-latest
        env: { APP_SECRET: "{{ secret }}" }
        ports: [{ name: web, port: 3000 }]
      connect:
        database: { DATABASE_URL: "{{ connection }}" }
```

- A member that names a Brick is pinned to the copy installed, as every
  instance pins its recipe. It can give `inputs`, answers for that Brick's
  form.
- A member written in place uses the group's inputs and has none of its own.
- `connect` names another member and the environment variables this one gets
  for reaching it.

A database inside a Compose project is only a container. As a group member it
is a database of its own, with the viewer, dumps, backups and permissions a
database has.

So far Kiln installs this much of a group, from any catalog whoever installs
it sees, and refuses a group Brick that does more:

- A member that names a Brick is a database, made from Kiln's own database
  Brick by that ID (`postgres`, `mysql`, `mariadb`, `redis`, `valkey`),
  whichever catalog the group is in. Its `inputs` are its answers.
- A member written in place is an App of any kind an App Brick can be: one
  that runs an image, or a Dockerfile or Compose file its recipe carries,
  written in it or kept beside it. One whose file is in a source (`path`)
  is refused, since nothing asks for a source for each member when a group
  is installed. It has what an App Brick may say so far and no more: its
  web port gets the App its address and first route, and each folder it
  keeps gets a volume, as an App Brick's do. A secret the group asks Kiln to
  make is made once and kept with the group's answers.
- `connect` gives an App its variables for a database of the group. In its
  templates `{{ connection }}` is the URL Kiln builds for the database's
  type, and `host`, `port`, `name`, `username` and `password` are its parts;
  the group's answers are there too.
- Whole database fields refresh on each deployment unless the App owner
  saves a fixed copy. Composed values, such as a URL with other text
  around a field, keep the value written when the recipe was applied.
- The databases are made first, then the Apps, all on one Relay. A member
  takes the group's name unless it has one of its own, or shares its kind
  with another member.
- A member that can't be made ends the install. What was made before it
  stays, in the group, to keep or delete.

Kiln's catalog has two: `umami`, and `wordpress`, which keeps its site in
`/var/www/html` beside a MySQL database.

## Settings

`settings` is reserved for what Hearth holds for an instance: volumes,
domains, limits, backups and schedules. Nothing defines it yet, so a Brick
that has it is refused like any other unknown field. An App's settings kept
in its repository are a [Kiln file](../../../docs/kiln-file.md), which is
not a Brick.

## Catalogs

A catalog lists Bricks at a URL. In `kiln.catalog/v2` each entry describes
one recipe revision. Kiln chooses the highest compatible revision per ID
before fetching the recipe. A new ID with no compatible revision stays
out of the install picker. An installation keeps the snapshot it already
has until an update is applied.

```yaml
format: kiln.catalog/v2
name: Kiln
recipes:
  - id: paper
    name: Paper
    revision: 2
    recipe: current/paper.yml
  - id: paper
    name: Paper
    revision: 3
    recipe: versions/3/paper.yml
    minKilnVersion: "0.1.0-nightly.20261216.034036"
```

The ID, revision (default 1) and optional `metadata.minKilnVersion` in
each recipe must match the index. Omit the minimum to allow any build
that understands the recipe. A minimum is inclusive and uses Kiln release
ordering. Timestamped nightlies sort by UTC date and time, then the stable
version follows all nightlies on its line. Use the first compatible build's
full version, without a leading `v`. See [publishing](../CONTRIBUTING.md)
for how to keep the older readers working.

Kiln also accepts the original path list. It has no version information
until Kiln reads each file, and supports one recipe per ID.

```yaml
format: kiln.catalog/v1
name: Kiln
author: QarthO
recipes:
  - current/paper.yml
```

Entries are paths relative to the catalog, or `https://` links.

A catalog on GitHub is read at a commit its repository published: its
default branch, or a branch or tag of its own, by name. It lists recipes of
that repository at that commit and no others on GitHub. GitHub serves any
commit of a repository's forks at the repository's own address, so a commit
ID, or a link into another repository, could pass a stranger's recipe off as
the repository's: Kiln refuses both. It keeps the commit it read, so a
catalog stays as it was when it was added. One stored before Kiln checked
this is set aside until it is added again.

A Brick goes by its ID after whose it is: `billy:paper`. Whose is where its
recipe is kept, which no catalog chooses for itself: the account, for one on
GitHub, and anywhere else the host with the first folder under it
(`gitlab.com/billy:paper`). Kiln's own go by their ID alone. An ID is unique
in its catalog, and one owner's catalogs can't have two Bricks by one ID:
Kiln refuses to add the catalog that brings the second. A name is for
reading and searching; an instance follows its Brick by where the recipe is
kept ([Instance updates](../../../docs/instance-updates.md#brick-revisions)).

## Security boundary

A Brick is executable infrastructure: its image, command and environment
decide what runs. Only install Bricks you trust. For a game server or a
database the Relay still enforces its own storage root, read-only root
filesystem, dropped capabilities, `no-new-privileges`, a process limit and
an isolated network; such a Brick can't ask for host paths, capabilities,
privileged mode or the Docker socket.

An App Brick that carries a Compose file is held to none of that: a Compose
file can bind the node's files, join its network and mount the Docker
socket, which is the node itself however it is mounted. So making an App,
from any Brick in any catalog, takes `app.create` and `app.manage` on its
Relay. A catalog's author decides what its Bricks run, and what their later revisions run: read a Compose
Brick's file before installing it, as you would one you were handed.

A custom Brick's link must use HTTPS, and one on GitHub names a branch or a
tag, as a catalog's does: what is installed from it is known by its
repository and path, and is offered that Brick's revisions if a catalog
holds it. Kiln takes the link to the raw file or to its page on GitHub,
keeps it as the raw address at that branch or tag, and reads it at the
commit the branch or tag is at, whoever reads it: a Relay, for a game
server's, or Hearth, for an App's or a group's, which reaches only public
addresses. A commit, a pull request or any other ref is refused. A branch
or tag with a slash in its name can't be told from a folder, and one called
`refs` reads as a ref spelled out, so neither can be linked to. Where a
branch and a tag share a name, the name reads the branch, and a link that
says the tag is refused. One saved from a link Kiln wouldn't take now is set
aside until it is saved again. A Relay operator may configure a local
`file:` catalog for development or air-gapped installations.

## From v1

`kiln.brick/v1` ([recipe-v1.md](recipe-v1.md)) described game servers only.
Kiln converts a v1 recipe wherever it reads one: a catalog or a link that
still serves v1, the copy a Relay keeps for each server, the Bricks and
catalogs Hearth stored, and the recipe inside a backup. New Bricks are
written in v2.

A server keeps the recipe it was made from, named by a checksum of the file
on its Relay. That file is never rewritten, so a server made from a v1 recipe
keeps a v1 file, read as v2 each time, until its Brick is changed or
reinstalled.

| v1                                               | v2                                                             |
| ------------------------------------------------ | -------------------------------------------------------------- |
| No kind                                          | `kind: game-server`                                            |
| `metadata.description`                           | `metadata.summary`                                             |
| `metadata.tags`                                  | `metadata.keywords`                                            |
| `metadata.game`                                  | `game-server.game`                                             |
| `metadata.documentation`                         | `metadata.links.docs`                                          |
| `constraints.architectures`                      | `metadata.platforms`                                           |
| `variables` (a map)                              | `inputs` (a list, so the form keeps its order)                 |
| `required: true`                                 | The default; `optional: true` otherwise                        |
| `description`                                    | `help`                                                         |
| `type: string`                                   | `text`; `select` with `options`                                |
| `sensitive`                                      | `secret` for text; `sensitive: true` on any other input        |
| `rules.{pattern,min,max,minLength,maxLength}`    | `pattern`, `min`, `max`                                        |
| `{{ variables.x }}`                              | `{{ x }}`                                                      |
| `runtime`                                        | `deploy` with `type: image`                                    |
| `runtime.name`                                   | `deploy.runtime`                                               |
| `runtime.environment`                            | `deploy.env`                                                   |
| `runtime.storage.mount`                          | The first of `deploy.volumes`                                  |
| `runtime.resources.memory`                       | `deploy.memory`                                                |
| `runtime.resources.pids`                         | `deploy.pids`                                                  |
| `runtime.resources.memoryReservation`            | Dropped: it never set anything                                 |
| `network.ports` and `primaryPort`                | `deploy.ports`; the primary port is first                      |
| `ports[].container`                              | `ports[].port`                                                 |
| `network.mode: minecraft-backend`                | `type: minecraft`                                              |
| `network.mode: direct`                           | No type                                                        |
| `network.supportsSrv`                            | `game-server.srv`                                              |
| `network.hostname`                               | Dropped: nothing read it                                       |
| `readiness.logs`                                 | `deploy.ready.log`                                             |
| `console.stopCommands`                           | `game-server.stop`                                             |
| A `memory` variable mapped to the memory limit   | Kept when converted; new Bricks write `deploy.memory` directly |
| Java chosen from the Minecraft version, in Kiln  | `suggest` rules on the Java input                              |
| Velocity's newest version, looked up by Brick ID | `minecraft.latestVersion: velocity`                            |
