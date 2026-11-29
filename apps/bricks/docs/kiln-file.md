# The Kiln file

A Kiln file is a Brick kept in the repository it deploys: `kiln.yaml`,
`kiln.yml` or `kiln.json`, at the repository's top. It says how Kiln runs
what is beside it, and the settings Hearth holds for what it makes. A
repository has one; one with two is refused, and says which.

It is a [`kiln.brick/v2`](brick-v2.md) recipe, read as one, with these
differences:

- **Its source is the repository it is in.** Nothing is chosen at install,
  and `deploy.path` is a file there.
- **It has no revisions.** An App that follows it reads it again at every
  commit it deploys.
- **`metadata` is optional.** A repository says who it is: its name is the
  Brick's, and its account the author. Whatever the file writes there
  stands.
- **`$schema` is allowed**, for an editor.
- **It keeps folders by name, mounts files, and has `settings`.**

The format is defined in
[`packages/contracts/src/kiln-file.ts`](../../../packages/contracts/src/kiln-file.ts).
What only a Kiln file says is taken out first, and what is left is checked
as any Brick is, so the two can't drift apart.

## What Kiln reads today

| Part                                   | Status                                          |
| -------------------------------------- | ----------------------------------------------- |
| `kind: app`                            | Read                                            |
| `kind: group`                          | Refused; to come                                |
| `deploy.type: dockerfile` or `compose` | Read, with `path` to the file in the repository |
| `deploy.type: image`                   | Refused: a Kiln file builds from its repository |
| `inputs`, `deploy.env`, `command`      | Read, as an App Brick's are                     |
| `deploy.ports`, `ready`                | Read, as an App Brick's are                     |
| `deploy.volumes`, `deploy.files`       | Read for a Dockerfile                           |
| `settings.domains`, `settings.limits`  | Read                                            |
| Backups, schedules, updates, tunnels   | Not in the format yet                           |

## An example

```yaml
format: kiln.brick/v2
kind: app
inputs:
  - { key: stripe_key, label: Stripe key, type: secret }
  - { key: session, label: Session secret, type: secret, generate: true }
  - { key: domain, label: Domain, type: text, default: acme.com }
deploy:
  type: dockerfile
  path: Dockerfile
  env:
    STRIPE_KEY: "{{ stripe_key }}"
    SESSION_SECRET: "{{ session }}"
    PUBLIC_URL: "{{ app.url }}"
    LOG_LEVEL: info
  ports:
    - { name: web, port: 3000 }
  volumes:
    - /app/uploads
    - { path: /app/cache, name: cache }
  files:
    - { path: /etc/app/config.json, from: ./deploy/config.json }
    - { path: /etc/app/flags, content: "beta=true\n" }
    - { path: /run/tls.key, input: tls_key }
settings:
  domains:
    - "{{ domain }}"
    - { host: "www.{{ domain }}", www: redirect }
  limits: { memory: 1G, cpu: 2 }
```

## Variables and secrets

A Kiln file never holds a secret. It declares one as an input, and Hearth
keeps its answer:

- `type: secret` asks for a value when the App is installed.
- `generate: true` has Kiln make one, once.
- `optional: true` lets it be left out; a variable or a file made from a
  blank answer is left out with it.

A commit that adds a question with no default has nothing to answer it
with. Its deployment is recorded as **Skipped**, naming what it asks, and
the App runs on as it was. Answering on the App's page deploys it.

`{{ app.url }}` and `{{ app.host }}` in `deploy.env` are the App's own
address: the first of `settings.domains`. A file that asks for one names a
domain.

## Folders and files

`deploy.volumes` are the folders of its container an App keeps, each on a
Kiln volume, for a Dockerfile. A Compose file declares its own.

| Entry                               |                                                  |
| ----------------------------------- | ------------------------------------------------ |
| `/app/uploads`                      | A volume of its own, known by the folder         |
| `{ path: /app/cache, name: cache }` | A volume known by `name`, so the folder can move |

A folder with no name is known by its path: changing the path starts an
empty volume and leaves the old one where it was. Name the ones that might
move. Which volume a folder is on stays its owner's to say in Hearth, so a
folder can be put on a volume that was already there.

`deploy.files` mounts files in its container, read-only, for a Dockerfile.
Each is written again by every deployment, so nothing an App writes to one
is kept.

| Entry                                              |                                          |
| -------------------------------------------------- | ---------------------------------------- |
| `{ path: /etc/app.json, from: ./deploy/app.json }` | A file in the repository, at that commit |
| `{ path: /etc/flags, content: "..." }`             | Written in the Kiln file                 |
| `{ path: /run/tls.key, input: tls_key }`           | One input's answer, kept in Hearth       |

`from` names a file below the repository's top, of at most 100 KB. Hearth
reads it, since a Dockerfile's checkout is gone once it has built. A folder
of files belongs in the image.

## Settings

`settings.domains` are the domains its website answers on, each routed to
its web port (the one of `deploy.ports` that is `http`, which an App's are
unless they say otherwise). An entry is a hostname, or `{ host, path, www }`
where `www` is `none`, `redirect` or `serve`. A hostname takes templates,
so one file serves a staging App and a production one with different
answers. Without any, a new App gets an address of Kiln's, as any does.

`settings.limits` are its memory and CPU: `{ memory: 512M, cpu: 1.5 }` for
a Dockerfile's one container, and for a Compose project each service's,
under `services`. A field it leaves out is its owner's.

## Once, or followed

Whoever installs an App from a repository with a Kiln file chooses, in
Hearth:

- **Use once.** The file is read then and never again. The App follows no
  Brick, and every part of it is its owner's.
- **Follow.** Every commit the App deploys is read again, before anything
  is sent to its Relay, and what the file says is the App's.

The choice is Hearth's and never the file's, so a repository can't make
itself followed. An App that deploys from a repository can start following
the file there later, and one that follows can stop: it stays as it is, and
all of it is its owner's again.

### What a followed file holds

The file holds what it sets and nothing else. A change in Hearth to
something it set is refused, and says where to change it:

| The file sets      | In Hearth                                            |
| ------------------ | ---------------------------------------------------- |
| A variable         | That line of the environment; other lines are free   |
| `command`, `ready` | The start command and health check                   |
| A folder           | Stays on a writable volume; which one is its owner's |
| A file             | Where it is mounted and what it holds                |
| A domain           | That route; other routes are free                    |
| A limit            | That field of that service                           |
| A published port   | That port of its container                           |

What it sets that its owner had set themselves becomes the file's.

### What a commit may change

| A commit                                 | Then                                                  |
| ---------------------------------------- | ----------------------------------------------------- |
| Adds or changes anything above           | It is applied, then the commit deploys                |
| Removes a variable, file, domain or port | It is removed                                         |
| Removes a folder                         | It is unmounted; its volume stays, with what it holds |
| Removes a limit                          | It stays as it last was, its owner's to change        |
| Adds a question with no answer           | The deployment is skipped until someone answers       |
| Can't be read or applied                 | The deployment fails, and the App stays as it was     |
| Has no Kiln file                         | The deployment fails: put it back, or stop following  |

A file never deletes a volume or what one holds.

The App's routes are saved before its configuration, since they are what
another App or someone's DNS can refuse. A deployment that then fails
leaves the App running what it ran with the new configuration saved, as a
Brick's revision does: deploying again tries it again.

### Whose it acts as

A followed file acts as the App's owner: its domains are claimed with
their DNS connections, and its changes take what the owner could do by
hand. An App with no owner, or whose owner can no longer act, fails its
deployments until it has one or stops following. So only an App's owner,
or an administrator, has it follow its file.

Whose pushes deploy at all is the source's to say: see
[Trusted accounts](../../../docs/app-deployments.md#trusted-accounts). A
push that is skipped changes no setting.
