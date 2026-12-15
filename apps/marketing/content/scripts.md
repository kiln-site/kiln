# Scripts and JSON

Use a named profile and machine-readable output for repeatable checks.

## Inspect a deployment

Set these example values to the intended profile and full App ID. Use a read-only link. Check the account before running an unattended job.

```sh
profile=staging
app=a7c39f204bd1
kiln whoami --profile "$profile"
kiln app info "$app" --profile "$profile" --json
```

Read JSON from stdout. Keep stderr separate for warnings. Only parse a successful response. Logs and configuration can contain secrets.

## Wait for startup

```sh
if kiln wait "$app" --profile "$profile" --state running --timeout 5m; then
  kiln app info "$app" --profile "$profile" --json
else
  echo 'Check the deployment and current revision' >&2
  exit 1
fi
```

A previous revision can still be running. Verify the [deployed commit](/deployments) and check the public URL before sending traffic. After a timeout, check **Deployments** and the App’s state before retrying.

## Match versions

Use `kiln about` and the Hearth release to check compatibility. The CLI uses `/api/cli/v2`. See the [API contract](https://github.com/kiln-site/kiln/tree/main/packages/contracts/src/cli-api), [exit codes](/troubleshooting) and [agent workflow](/agents).
