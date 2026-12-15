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
| `healthcheck` | `{ command: wget -qO- localhost:3000/health }` |
| `command` | `npm start` |
| `ports` | `[{ containerPort: 2525, hostPort: 2525 }]` |

For Compose, set `build: { type: compose, path: compose.yaml }` and define commands, checks and ports in Compose. Keep [secrets](/variables) in Hearth.

`kiln app kiln-file unfollow <app-id>` keeps current settings. Following again starts a deploy. See the [complete format and ownership rules](https://github.com/kiln-site/kiln/blob/main/docs/kiln-file.md).
