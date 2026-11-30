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

## Using it

This is the format alone: Hearth doesn't read a repository's Kiln file yet.
Initializing an App from one, and following it so each commit the App
deploys is read again, are to come, as are an App's web routes.
