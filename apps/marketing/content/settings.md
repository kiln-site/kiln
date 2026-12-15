# Platform settings

Manage one installation across Hearth and its Relays.

## Change a value

As a platform administrator, open **Kiln → Info → Settings**. For example, set `KILN_CLI_DEFAULT_ACCESS_DAYS` to `30` to change the default lifetime for new CLI links.

Saved values take precedence over initial environment variables. Clear a setting to return to its default. Restart components marked **Restart to apply**, including affected email, sign-in and telemetry services.

## Resolve differences

A Relay with its own environment value can differ. Review the named machines before choosing **Sync with the installation**. Confirm each Relay accepted the change.

## Change the panel URL

Prepare DNS and HTTPS first. Set `KILN_URL` to the address people use, such as `https://hearth.example.com`. Check sign-in, CLI profiles, Relay connectivity and GitHub callbacks. Register passkeys again on the new host.

For lost access, see [recovery from the host](https://github.com/kiln-site/kiln/blob/main/docs/kiln-settings.md#without-the-page).
