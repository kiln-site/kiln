# Images and Compose

Deploy an existing image or run several services as one App.

## Docker image

In **Infrastructure → Instances**, choose **+ → App → Docker image**. Set the image and container port. This example serves a static site.

```sh
kiln apps create '<relay-id>' docker-image --name welcome \
  --variable image=nginx:alpine --variable port=80
```

Verify the image in **Info** and add a [web route](/domains) to port 80.

## Compose

Save this file locally. Each service has its own logs and terminal.

```yaml title="compose.yaml"
services:
  web:
    image: nginx:alpine
  cache:
    image: redis:7-alpine
```

```sh
kiln apps create '<relay-id>' compose --name dashboard --file ./compose.yaml
kiln logs '<app-id>' --service web --limit 50
```

Route traffic to service `web` on port 80. Keep the cache private. Use a [GitHub source](/apps) for builds that require repository files. A standalone file upload sends only that file.

## Change a service

Inspect `kiln app config <app-id>`. Edit Compose-owned settings in Compose, then [deploy](/deployments). Use [volumes](/volumes) for persistent data.
