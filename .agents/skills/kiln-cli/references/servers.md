# Game servers

Check `kiln relay info <relay-id>` for capacity and
`kiln bricks list --kind server` for supported recipes, versions and inputs.
Confirm whether provisioning should start the server.

```sh
kiln servers create <relay-id> paper --name survival --alias survival --memory 4GiB --disk 25GiB
kiln server info <id>
kiln server startup <id> --memory 6GiB --cpu 2
kiln server wait <id>
```

- Use positional Brick ID or `--brick` on create. Supplying a custom HTTPS
  recipe can save it to the account. Review its origin and contents first.
  Choose a stable `--alias` so an [App](apps.md) can reference the game
  server with `{{ survival.host }}` and `{{ survival.port }}` after approval.
- `kiln server startup <id>` with flags patches supplied settings.
  `kiln server brick <id> <brick>` or `startup --brick` switches recipes,
  resetting inputs to the new defaults plus supplied variables.
- Match declared inputs. `--game-version` and `--java-version` override
  `--variable version=…` and `--variable java_version=…`.
- Recipe or input changes can restart a server. `--no-start` leaves it
  stopped. Limits can succeed before a startup change fails. Recheck
  `kiln server info <id>` before retrying.
- On `creation_failed`, inspect the reason. A failed creation can require
  [deletion](instances.md) and a new create. Never automate that recovery.

See [console and logs](logs.md), [files](files.md) and [join addresses](networking.md).
