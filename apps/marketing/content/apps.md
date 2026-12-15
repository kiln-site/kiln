# Deploy from GitHub

Turn a repository with a Dockerfile into a running App.

## Connect a source

Open **Infrastructure → Sources → Add source**. Choose a GitHub account or organization and install the GitHub App on the repository. Include public repositories too.

```sh
kiln sources list
kiln sources repos '<source-id>'
kiln relays list
```

## Create the App

In **Infrastructure → Instances**, select **+ → App → Dockerfile**. Name the App and set **Web port** to the port your process listens on. Choose **Repository**, select the source, repository, branch and Relay, then **Deploy**.

```walkthrough
app
```

Use the [CLI](/cli) to deploy `owner/scores` listening on `0.0.0.0:3000`.

```sh
kiln apps create '<relay-id>' dockerfile --name scores --alias scores \
  --repo owner/scores --source '<source-id>' --branch main \
  --variable port=3000
```

Use `--path` for a different Dockerfile. Omit the port for a worker. To keep settings in Git, use a [Kiln file](/kiln-file) instead.

## Check the release

Creation requests a deploy. Open **Infrastructure → Deployments** and check the commit and build log. Visit the App's URL under **Network** or [add a domain](/domains).

```sh
kiln app wait '<app-id>'
kiln app info '<app-id>'
kiln logs '<app-id>' --deployment
```

If creation only partly succeeds, keep the ID and [repair the App](/deployments) before trying again.
