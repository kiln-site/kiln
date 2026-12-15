# Get started

Run apps, game servers and databases on your own machines.

## Install Kiln

Start on Linux with 2 GB RAM and ports 80 and 443 free. See [other setups](/install).

```sh
curl -fsSL https://kiln.site/install | sh
```

Follow the private setup link to create your admin account. Save Kiln’s recovery code separately from your backups. Hearth is the web panel. Your first Relay runs workloads on this machine.

## Explore Hearth

```walkthrough
tour
```

[Deploy an App](/apps) · [Start a game server](/game-servers) · [Create a database](/databases) · [Add a Relay](/relays)

## Use the CLI

Install the [CLI](/cli) and [coding agent skill](/agents) together from your project on Linux or macOS.

```sh
curl -fsSL https://kiln.site/install | sh -s -- --cli --skill
kiln about
kiln skill show apps
```

Use `--cli` or `--skill` alone to install just one. For Node.js 20+, run `npm install --global kiln-cli`.

## First deployment

Push this [Kiln file](/kiln-file) beside your Dockerfile on `main`. This example runs a worker without a public route.

```yaml title="kiln.yaml"
format: kiln.file/v1
build:
  type: dockerfile
  path: Dockerfile
```

[Connect GitHub](/apps) and sign in with `kiln login https://hearth.example.com`. Replace the URL, repository and IDs with your own.

```sh
kiln whoami
kiln relays list
kiln sources list
kiln apps create '<relay-id>' --name scores --repo owner/scores \
  --source '<source-id>' --branch main --kiln-file follow
```

Check the revision under **Deployments**. Follow reads the file on every deploy.
