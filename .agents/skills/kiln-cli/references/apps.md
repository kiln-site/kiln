# Deploy an App

Inspect the project first. Look for `kiln.yaml`, `kiln.yml` or `kiln.json`
at the root, a Dockerfile or Compose file, the actual listening port and
interface, required variables, data stores and a health endpoint. Distinguish
a web process from a worker. Never invent a registry image or credentials.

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
kiln apps create <relay-id> dockerfile --name api --repo owner/api \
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
- For an existing Kiln file, review its build, secrets, mounts, databases and
  routes first. Use `kiln apps create <relay-id> --name api --repo owner/api --source <source-id> --branch main --kiln-file follow`.
  Omit the Brick. `follow` reapplies file-owned settings on deployment.
  `init` imports them once. A Dockerfile project needs no new Kiln file by
  default. See `kiln about` for the matching [format](https://github.com/kiln-site/kiln/blob/main/docs/kiln-file.md).

## Provision and verify

Creation normally requests the first deployment. GitHub pushes also deploy
by default. To stage an App for secrets or data, add `--no-deploy` and,
for a repository, `--no-auto-deploy`. Using only the latter still deploys once.

- With a Brick, use either `--database <id>` or `--new-database <brick>`.
  A Kiln file can provision its own databases. Reuse a matching one on the
  same Relay with `--kiln-database key=<id>`. `--no-group` skips grouping.
- Check `kiln variables list --json` for saved references, IDs and scopes.
  Approve only requested bindings. Use `--shared-variable NAME=<variable-id>`
  or `--bind DB_HOST=mysql.host@<instance-id>`. `--alias` names an instance
  for references. Continue using full IDs in CLI calls.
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
  it changes the image, Compose file, Dockerfile, command or health check.
  Check ownership first. Change file-controlled settings in the repository.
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
