# Run a fork

Publish your own distribution from a public GitHub fork.

## Configure releases

Keep publishing disabled while running checks. In repository **Settings → Secrets and variables → Actions**, set `PUBLISH_IMAGES=true` when ready. Set `CLI_DEFAULT_URL` for a default panel and `NPM_PACKAGE` only for a package you own.

## Verify the distribution

Check the release manifest, public GHCR images and native CLI downloads. Confirm `kiln about` points to your source. Test installation and updates on a fresh machine before moving workloads.

Fork images have no upstream telemetry fallback. Treat any baked-in exporter headers as public. Follow the [publishing guide](https://github.com/kiln-site/kiln/blob/main/docs/forking.md) for runner, package and deployment settings.
