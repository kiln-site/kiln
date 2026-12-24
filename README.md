<p align="center">
  <a href="https://kiln.site"><img src="apps/marketing/src/assets/app-icon-192.png" width="88" height="88" alt="Kiln"></a>
</p>

<h1 align="center">Kiln</h1>

<p align="center">
  <strong>The panel for everything.</strong><br>
  Deploy apps from GitHub, host game servers, and manage databases on your own machines.
</p>

<p align="center">
  <a href="https://kiln.site/#kiln-file">Kiln file example</a> ·
  <a href="docs/self-hosting.md">Self-hosting</a> ·
  <a href="apps/cli/README.md">CLI</a> ·
  <a href="https://discord.gg/gu76VAtSK5">Discord</a>
</p>

<p align="center">
  <a href="https://skills.sh/kiln-site/kiln/kiln-cli"><img src="https://skills.sh/b/kiln-site/kiln" alt="Kiln on skills.sh"></a>
</p>

[![Hearth’s file tree, a server configuration diff, a SQLite table and an NBT file](assets/hearth-files.gif)](https://kiln.site/#editor)

## Self-host Kiln

Run this on a Linux machine with at least 2 GB of RAM.

```sh
curl -fsSL https://kiln.site/install | sh
```

Open the setup link to create your admin account. **Hearth** is the web panel.
A **Relay** runs containers on each machine. Choose **Add Relay** in Hearth to
connect another machine.

Kiln is in early development. Official images send [telemetry](docs/telemetry.md)
by default. To opt out, replace `| sh` with `| sh -s -- --no-telemetry`.

[Docker Compose](docs/self-hosting.md#install) · [Upgrading an old Compose stack](docs/self-hosting.md#from-kilns-old-composeyaml) · [Host access](docs/relay-runtime.md#host-access) · [Backups](docs/backups.md) · [Bricks](apps/bricks/README.md)

## Host your site with just one file

Add [`kiln.yaml`](apps/marketing/src/assets/kiln.yaml) beside your Dockerfile
at the root of your GitHub repository. This example routes traffic to port 3000
and connects MySQL and Redis without storing passwords in Git.

```yaml
format: kiln.file/v1
alias: scores

build: # Build from the repo root
  type: dockerfile
  path: ./Dockerfile

routes: # Set your domain and app port
  - hostname: scores.example.com
    targetPort: 3000
    primary: true

databases: # Create MySQL and Redis
  main:
    brick: mysql
  cache:
    brick: redis

environment: # Keep credentials out of Git
  MYSQL_URL: "{{ main.url }}"
  REDIS_URL: "{{ cache.url }}"
```

Change the hostname and port to match your site, then push to GitHub.
Choose **Follow** when adding the App in Kiln to apply the file on every deploy.

[Kiln file reference](docs/kiln-file.md) · [Deploy from the CLI](.agents/skills/kiln-cli/references/apps.md)

## CLI and coding agents

From your project on Linux or macOS, install the CLI and [agent skill](.agents/skills/kiln-cli/SKILL.md) together.

```sh
curl -fsSL https://kiln.site/install | sh -s -- --cli --skill
```

Omit `--cli` for just the skill. Already have the CLI? Run `kiln skill install`
in your project or `kiln skill show apps` to read the deployment guide offline.

[All install options](apps/cli/README.md#install) · [Panel features](.agents/skills/kiln-cli/references/hearth.md)

## Contributing

[Development setup](docs/development.md) · [Contributing and CLA](CONTRIBUTING.md) · [Report a vulnerability](SECURITY.md) · [Publishing a fork](docs/forking.md)

[AGPL-3.0](LICENSE) · [Commercial license](COMMERCIAL_LICENSE.md)

Copyright © 2026 Marco Technology Consulting Inc. (“QuartzDev”).
