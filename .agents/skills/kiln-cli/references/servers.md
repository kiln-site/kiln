## Create a game server

Create a game server on a provisioning-enabled Relay with a Brick ID from the
account's Hearth catalogs or a custom HTTPS recipe:

```sh
kiln servers create <relay-id> paper --name survival --memory 4GiB --disk 25GiB
kiln servers create <relay-id> paper --name capped --cpu 1.5 --memory 6GiB
kiln servers create <relay-id> https://example.com/custom-brick.yml \
  --name custom --variable version=1.0.0
kiln servers create <relay-id> --brick paper --name quiet --no-start
```

`--brick <id|url>` can name the Brick instead of the positional argument.
An HTTPS address none of the account's catalogs has is saved as its custom
Brick first, as Hearth's Brick picker does.

Server creation requires a full-access CLI credential. Platform administrators
can create on any Relay; Bring Your Own Relays users can create only on Relays
they paired. Omitting `--disk` provisions `5GiB` of storage, and omitting
`--memory` takes the Brick's recommended memory. Servers have no CPU limit
unless one is set. The limits take the values `kiln limits` does. Names are
at most 32 characters. `--no-start` leaves the new server stopped.
`--variable`, `--game-version` and `--java-version` work as in
`server startup` below. Each command sends Hearth one key for the server it
creates, so a request that is retried can't create two.

Limits more than the Relay can assign are refused (`invalid_request`);
check `kiln relay info <relay-id>` first. `kiln wait <id>` tells whether a
new server came up. One whose creation failed can only be deleted: `power`,
`deploy`, `rename`, `limits`, `server startup`, `console`, `files` and SFTP
answer `creation_failed` with the `kiln delete` command.

## Bricks and startup settings

Change a game server's Brick with an ID from the account's Hearth catalogs or
a custom HTTPS recipe:

```sh
kiln server brick <id> paper --memory 4GiB --game-version 1.21.11
kiln server brick <id> https://example.com/custom-brick.yml \
  --variable channel=stable
```

Changing Bricks starts from the new recipe's defaults plus variables supplied
on the command. It does not carry old Brick variables into the new recipe.

Patch settings on the current Brick while preserving variables that are not
mentioned:

```sh
kiln server startup <id> --memory 6GiB --cpu 2
kiln server startup <id> --disk none --java-version 25
kiln server startup <id> --game-version 1.21.11 \
  --variable online_mode=false
kiln server startup <id> \
  --variable java_args="-XX:+UseG1GC -XX:+AlwaysPreTouch"
```

`--brick <id|url>` on `server startup` replaces the Brick too. Use
`--variable name=value`, repeatable; the value is everything after the first
`=`, so it may contain `=` itself. A name is the variable's as its Brick
declares it: lowercase letters, digits and underscores, starting with a
letter, up to 48 characters. A value is written as it is, a number or a
boolean too, such as `slots=20` or `debug=true`: Hearth reads it as the
Brick's input holds it. `--game-version` sets `version` and
`--java-version` sets `java_version`, overriding a `--variable` for the same
name. A Brick refuses a variable it doesn't declare.

A Brick or variable change starts the server again unless `--no-start` is
given, which leaves it stopped. `--memory`, `--cpu` and `--disk` are sent as
their own change, first, so the server starts with them; settings omitted
are preserved. If the limits change but the startup change is then refused,
the error says that the limits were changed and the startup settings were
not; if the startup request got no answer, it says whether they changed is
unknown: check `kiln info <id>` before retrying. Startup changes require full
CLI access, read access to the configuration and
`instance.configuration.write`, plus `instance.limits.write` to change limits
and power permission to start it. Use `--no-start` on a stopped server when
no power permission is granted.
