# Deployments

Check what shipped, diagnose a failed build or return to an earlier revision.

## Deploy on push

GitHub Apps normally deploy on creation and on each push to the selected branch. Review **Sources** for repository access and trusted accounts. To stage secrets first, create with both `--no-deploy` and `--no-auto-deploy`.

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

Compare `deployment.state` and the commit with **Infrastructure → Deployments**. Check the runtime log and request the real health URL. The old revision can still serve traffic after a failed build.

## Roll back

Select a known good commit in the App's deployment history and redeploy it. Check its compatibility with the current database and volumes first. A code rollback leaves data in place.

For a queued deploy, inspect **Operations**, Relay connectivity and [resource limits](/instances). For a failed health check, verify the command exists in the image and the port matches the listening process.
