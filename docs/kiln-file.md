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
build: { type: dockerfile, path: Dockerfile }
command: npm start
healthcheck: { command: wget -qO- localhost:3000/health }
environment:
  LOG_LEVEL: info
  WORKERS: 4
ports:
  - { containerPort: 2525, hostPort: 25 }
mounts:
  - { path: /app/uploads, volume: uploads }
  - { path: /etc/app/config.json, file: deploy/config.json }
  - { path: /etc/app/flags, content: "beta=true\n" }
  - { path: /var/run/docker.sock, host: /var/run/docker.sock, readOnly: true }
limits: { memory: 1G, cpu: 2 }
```

## What it sets

It starts by saying which format it is written in, `format: kiln.file/v1`,
as a Brick says its own, so the format can change without what an older
file means changing with it. One that doesn't say, or says a version Kiln
doesn't read, is refused.

Every other part but `build` can be left out. A file sets what it says and
nothing else: a part it leaves out is its owner's, to set in Hearth.

| Part          | The setting in Hearth                |                                           |
| ------------- | ------------------------------------ | ----------------------------------------- |
| `build`       | The source's build file              | `type`: `dockerfile` or `compose`; `path` |
| `command`     | Start command                        | For a Dockerfile                          |
| `healthcheck` | Health check                         | `{ command }`, for a Dockerfile           |
| `environment` | Variables, a name to a value         | Other variables are its owner's           |
| `ports`       | Published ports                      | For a Dockerfile                          |
| `mounts`      | Volumes, files and paths on the node | See below                                 |
| `limits`      | Memory and CPU                       | See below                                 |

A Compose file says how each of its services starts, is checked and is
published, as Hearth's pages leave those to it, so a file that builds one
is refused `command`, `healthcheck` and `ports`.

A Kiln file never holds a secret. A secret is a variable its owner sets in
Hearth, which the file leaves alone because it doesn't name it. A file sets
1,024 variables at most.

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

### Limits

`limits` are memory and CPU: `{ memory: 512M, cpu: 1.5 }` for a Dockerfile's
one container, and for a Compose project each service's, under `services`.
A field it leaves out is its owner's.

## Initialized, or followed

Whoever adds an App from a repository with a Kiln file chooses, in Hearth:

- **Initialize.** The file sets the App up, and is never read again. Every
  setting is its owner's to change in Hearth from then on.
- **Follow.** Every commit the App deploys is read again, before anything
  is sent to its Relay, and what the file says is the App's.

The choice is Hearth's and never the file's, so a repository can't make
itself followed. An App that deploys from a repository can start following
the file there later, and one that follows can stop: it stays as it is, and
every setting is its owner's again.

Either way the file is read at the branch's newest commit, a volume it
names is made for the App, called after the App and the name, and its
repository is saved and its first deployment asked as choosing a repository
for any App does. An App's web routes are to come.

### What a followed file holds

The file holds what it sets and nothing else. A change in Hearth to
something it set is refused, and says where to change it:

| The file sets            | In Hearth                                          |
| ------------------------ | -------------------------------------------------- |
| A variable               | That line of the environment; other lines are free |
| `command`, `healthcheck` | The start command and health check, each when set  |
| A mount                  | That mount, whole; other mounts are free           |
| A published port         | That port; other ports are free                    |
| A limit                  | That field of that service                         |
| `build`                  | The source's build file; its branch stays free     |
| Anything                 | That it deploys from a repository at all           |

What it sets that its owner had set themselves becomes the file's. What it
doesn't say stays as its owner has it: an App with a start command of its
own keeps it when it follows a file that names none.

### What a commit may change

| A commit                           | Then                                                  |
| ---------------------------------- | ----------------------------------------------------- |
| Adds or changes anything above     | It is applied, then the commit deploys                |
| Removes a variable, mount or port  | It is removed                                         |
| Moves a volume to another `path`   | The same volume is mounted there, with what it holds  |
| Removes a volume's mount           | It is unmounted; the volume stays, with what it holds |
| Removes `command` or `healthcheck` | The App goes back to its image's own                  |
| Removes a limit                    | It stays as it last was, its owner's to change        |
| Can't be read or applied           | The deployment fails, and the App stays as it was     |
| Has no Kiln file                   | The deployment fails: put it back, or stop following  |

A file never deletes a volume or what one holds.

A deployment that fails after its settings are saved leaves the App running
what it ran with the new settings saved: deploying again tries it again.
While a followed App deploys, a change to its settings by hand waits for
the deployment, which holds them to apply the file.

### Whose it acts as

A followed file acts as the App's owner, and is held to what setting each
thing by hand takes of them, at every deployment:

- `app.manage` on its Relay, since owning an App isn't configuring it;
- `instance.limits.write` when it changes a limit;
- `relay.files.write` when it mounts a path on the node.

An App with no owner, or whose owner can no longer act or may not do what
the file says, fails its deployments, saying so, until that is put right or
it stops following. So only an App's owner, or an administrator, has it
follow its file. Making an App from one takes the same of whoever adds it,
and `app.create`.

Whose pushes deploy at all is the source's to say: see
[Trusted accounts](app-deployments.md#trusted-accounts). A push that is
skipped changes no setting.
