# Kiln file

Keep build settings, routes and database bindings beside your code.

## Start with a Dockerfile

Commit one of `kiln.yaml`, `kiln.yml` or `kiln.json` at the repository root. This App listens on port 3000. Replace the domain and ensure your DNS points at the Relay.

```yaml title="kiln.yaml"
format: kiln.file/v1
alias: scores
build:
  type: dockerfile
  path: Dockerfile
routes:
  - hostname: scores.example.com
    targetPort: 3000
    primary: true
databases:
  main:
    brick: postgres
    alias: scores-db
environment:
  DATABASE_URL: "{{ main.url }}"
  APP_URL: "{{ self.url }}"
```

Only `format` and `build` are required. Omit `routes` for a worker. Keep `main` stable so the App keeps its database binding.

## Add tags at setup

Platform administrators can put [tags](/tags) at the top level for the App and under each database for that database.

```yaml
format: kiln.file/v1
build: { type: dockerfile, path: Dockerfile }
tags: [production]
databases:
  main:
    brick: postgres
    tags: [production, nightly]
```

Kiln creates missing tags and reuses existing ones, ignoring case. Here both instances get `production` and only the database gets `nightly`. Selecting an existing database leaves its tags unchanged. A platform administrator creating a new database also gets its Brick’s defaults. Other installers skip Brick defaults with a warning. Explicit tags for new instances require a platform administrator.

Tags apply at creation in both modes. Later commits leave membership alone. Edit it on **Info**.

## Follow or initialize

Push to `main`. Under **Instances → + → App → Dockerfile**, select your [GitHub repository and branch](/apps). Choose **Follow** to reapply the file on deploy. Choose **Initialize** to import once and edit in Hearth.

```sh
kiln apps create '<relay-id>' --name scores --repo owner/scores \
  --source '<source-id>' --branch main --kiln-file follow
```

Use `--kiln-database main=<database-id>` to reuse a matching database on the same Relay. Check the deployed revision and database connection.

## Change settings

| Field | Example |
| --- | --- |
| `limits` | `{ memory: 1G, cpu: 2 }` |
| `mounts` | `[{ path: /data, volume: uploads }]` |
| `healthcheck` | `{ http: /health, port: 3000 }` or `{ command: … }` |
| `command` | `npm start` |
| `ports` | `[{ containerPort: 2525, hostPort: 2525 }]` |

For Compose, set `build: { type: compose, path: compose.yaml }` and define commands, checks and ports in Compose. Keep [secrets](/variables) in Hearth.

`kiln app kiln-file unfollow <app-id>` keeps current settings. Following again starts a deploy. See the [complete format and ownership rules](https://github.com/kiln-site/kiln/blob/main/docs/kiln-file.md).
