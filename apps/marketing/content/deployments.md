# Deployments

Check what shipped, diagnose a failed build or return to an earlier revision.

## Deploy on push

With **Deploy on push**, Hearth receives GitHub webhooks or polls the branch every minute. Under **Sources**, review trusted accounts and **Always Trust Maintainers**. With neither, any push can deploy. Manual deployments bypass this check.

To stage secrets first, create with both `--no-deploy` and `--no-auto-deploy`.

```sh
kiln app auto-deploy '<app-id>' off
kiln deploy '<app-id>'
```

## Verify a rollout

```sh
kiln logs '<app-id>' --deployment
kiln app info '<app-id>' --json
kiln app logs '<app-id>'
```

Compare `deployment.state` and the commit with **Infrastructure → Deployments**. Check the runtime log and request the real health URL. A failed build can leave the old revision serving traffic.

A new container takes over once its health check passes. Kiln uses the `HEALTHCHECK` in your image or the `healthcheck` in your Compose file. To set your own, open the App’s **Info** page and choose **Health check** in the Container section: request a path such as `/health`, or run a command.

An HTTP check runs inside the container, which needs `curl` or `wget`. Any answer under 400 passes. Choose a path that doesn't redirect, since `wget` follows redirects.

Published ports, Tailscale, shared writable storage, some Compose settings or limited memory can force Kiln to stop the old containers first. Check the deployment log for the reason. Keep persistent data in [volumes](/volumes).

## Roll back

Select a known good commit in the App's deployment history and redeploy it. Check its compatibility with the current database and volumes first. A code rollback leaves data in place.

For a queued deploy, check **Deployments**, Relay connectivity and [resource limits](/instances). For a failed health check, verify the command exists in the image and the port matches the listening process.

## Other workloads

Game server installs, redeploys and Brick changes also appear in **Deployments**. Redeploying a database replaces its container on the same volume. Back up first. Restarting the old container cannot undo data changes.
