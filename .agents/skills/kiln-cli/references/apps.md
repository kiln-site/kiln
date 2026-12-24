# Deploy an App

Inspect the project first. Look for `kiln.yaml`, `kiln.yml` or `kiln.json`
at the root, a Dockerfile or Compose file, the actual listening port and
interface, required variables, data stores and a health endpoint. Distinguish
a web process from a worker. Never invent a registry image or credentials.

For a private web App use [tunnel HTTPS](networking.md#private-https-for-apps)
and its internal HTTP port. Skip public domain and port setup.

## GitHub to Dockerfile

For a rehearsal, keep unknown IDs as placeholders. Before a real create,
verify the account, Relay capacity, existing Apps, approved repository
access and Brick inputs.

```sh
kiln whoami
kiln relays list
kiln apps list --relay <relay-id>
kiln sources list
kiln sources repos <source-id>
kiln bricks list --kind app
```

For an HTTP app listening on 0.0.0.0:3000 with a root Dockerfile on main, run

```sh
kiln apps create <relay-id> dockerfile --name api --alias api --repo owner/api \
  --source <source-id> --branch main --variable port=3000
```

Use the real container port. The Dockerfile Brick's optional `port` input
lets Kiln route its web address. Omitting it can succeed without an address.
A worker may need none. The Brick's web port is distinct from publishing a
host port. Use `--path` for a nondefault build file. A Dockerfile that copies
project files needs repository build context. `--file` sends only the file.

## Choose the source

- One usable GitHub source can be selected automatically. Otherwise specify
  `--source`. Check [source access](bricks.md) if the repository is missing.
- For a standalone Compose file use `kiln apps create <relay-id> compose --name stack --file ./compose.yaml`.
  For a repository use `--repo` instead of `--file`.
- For an existing image use `kiln apps create <relay-id> docker-image --name api --variable image=nginx:alpine --variable port=80`.

## Private images

Whatever an App pulls (its image, Compose services or a Dockerfile's `FROM`)
uses the saved registry logins it is given, one for each registry.

```sh
kiln registries list
kiln registries add ghcr.io --username octocat --relay <relay-id> --password-stdin < token.txt
kiln apps create <relay-id> docker-image --name api \
  --variable image=ghcr.io/owner/api:1 --registry-login <login-id>
kiln app config <app-id> --registry-login <login-id>
```

- Reuse a listed login for the image's registry. Several can match: ask which.
  Use `docker.io` for Docker Hub.
- Ask for a token that can only pull. Whoever controls an App that uses a
  login could read it. Never put it in an argument.
- `--registry-login` on `kiln app config` replaces every login the App had.
  Repeat it for several registries, or pass `--no-registry-logins`.
  It applies on the next deployment.
- Replace an expiring token with
  `kiln registries update <login-id> --password-stdin`.
- A saved login is not tried until an App pulls with it. After a failed pull,
  check the login's registry, username and token scope.

## Kiln files and variable references

Reuse an existing Kiln file. A Dockerfile project can deploy without one.
When asked to write one, put `kiln.yaml` at the repository root. See
`kiln about` for the matching [format](https://github.com/kiln-site/kiln/blob/main/docs/kiln-file.md).
Review the build, secrets, mounts, databases and routes. Include only what
the project needs.

Platform administrators can set `tags: [production]` at the top level for
the App and under each database for that database. Kiln creates or reuses
tags at setup. Existing databases keep their tags unchanged.
Later commits leave tags alone. Check with `kiln list --tag production`.

This example uses PostgreSQL, a saved API key and a web route. Replace
the hostname and port with the approved domain and actual listening port.

```yaml
format: kiln.file/v1
alias: api
build: { type: dockerfile, path: Dockerfile }
databases:
  main: { brick: postgres, alias: api-db }
environment:
  DATABASE_URL: "{{ main.url }}"
  API_KEY: "{{ var.API_KEY }}"
  APP_URL: "{{ self.url }}"
routes:
  - { hostname: api.example.com, targetPort: 3000, primary: true }
```

Prefer quoted whole-value references in `environment` over `connect` for
individual fields. Keep existing database keys stable. Here `main` selects
the database in this file. A new database gets the alias `api-db` for
other Apps to reference. Use full IDs in CLI commands.
To reuse a matching database on the same Relay, add
`--kiln-database main=<database-id>`. It keeps its alias.

Check scope and ID with `kiln variables list --json`. Grant only the
requested input. Once the file is on the chosen branch, omit the Brick.

```sh
kiln apps create <relay-id> --name api --repo owner/api --source <source-id> \
  --branch main --kiln-file follow --shared-variable API_KEY=<variable-id>
```

- `follow` reapplies file settings on deployment. `init` imports them once.
  `--no-group` skips grouping.
- For a separate instance, pair `PROXY: "{{ velocity.host }}"` with
  `--bind PROXY=velocity.host@<instance-id>`. Verify the source even for
  a unique alias. Approve new fields in Hearth before redeploying.
- Use `{{ self.url }}` for the App's primary HTTPS URL when it has a web
  route. Declare the route in `routes` if needed on the first deploy.

## Provision and verify

Creation normally requests the first deployment. GitHub pushes also deploy
by default. To stage an App for secrets or data, add `--no-deploy` and,
for a repository, `--no-auto-deploy`. Using only the latter still deploys once.

- With a Brick, use either `--database <id>` or `--new-database <brick>`.
- Save the new ID even on partial success. Check warnings and `sourceError`,
  `deployError`, `routeError` and `groupError` in JSON. Repair failed steps
  on the existing App. Do not repeat creation.

After a deployment starts, check readiness, the revision and both logs.

```sh
kiln app wait <app-id>
kiln app info <app-id>
kiln logs <app-id> --deployment
kiln app logs <app-id>
kiln domains list <app-id>
```

Check `deployment.state` in `kiln app info <app-id> --json`. An old revision
can stay running after a failed deploy. Test the actual URL and health path. If a custom route was requested, use
`kiln domains add <app-id> api.example.com --port 3000` and verify DNS/TLS.
See [networking](networking.md).

## Change an existing App

- `kiln app config <id>` reads saved and deployed configuration. With flags
  it changes the image, Compose file, Dockerfile, command, health check or
  [registry logins](#private-images).
  `--health-check` takes a command, or an HTTP request as `GET :3000/health`.
  Check ownership first. Change file-controlled settings in the repository.
- `kiln app brick <id>` shows the answers an App was installed with and which
  can change. Change them with `--variable key=value` or `--unset key`, and
  pass a secret privately via `--file -`. Don't set the variables they fill
  with `env set`: those are refused while the App follows its Brick. Report
  any `warning` before deploying: lowering a retention deletes data.
- `kiln app env list <id>` shows names. Pass secret values privately via
  `kiln app env set <id> --file -`. Remove named keys with
  `kiln app env unset <id> KEY`. Check results after multi-key changes.
- `kiln app source <id> --repo owner/api --branch main --build dockerfile`
  changes the source. Verify the source ID and path. Add `--deploy` only
  to deploy immediately. `kiln app auto-deploy <id> on` or `off` controls pushes.
- `kiln app kiln-file follow <id>` requests a deployment immediately and
  needs the owner or an administrator. `kiln app kiln-file unfollow <id>`
  retains current settings but releases file control.
- Environment, mount and runtime changes generally apply on the next
  deployment. Use `kiln deploy <id>` when authorized, then verify again.
