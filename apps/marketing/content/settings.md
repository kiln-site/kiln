# Platform settings

Manage one installation across Hearth and its Relays.

## Change a value

As a platform administrator, open **Kiln → Info → Settings**. For example, set `KILN_CLI_DEFAULT_ACCESS_DAYS` to `7` to change the default lifetime for new CLI links.

Saved values take precedence over initial environment variables. Clear a setting to return to its default. Restart components marked **Restart to apply**, including affected email, sign-in and telemetry services.

## Resolve differences

A Relay with its own environment value can differ. Review the named machines before choosing **Sync with the installation**. Confirm each Relay accepted the change.

## Limit container logs

Each container Kiln creates keeps up to 100 MB of logs on its Relay. Set `KILN_CONTAINER_LOG_LIMIT` to another amount, such as `50m` or `1g`. It applies as a container is next created or redeployed. To keep logs for longer, [set up a log drain](/observability).

## Send a heartbeat

Set `KILN_HEARTBEAT_URL` to have a monitor outside Kiln [tell you when Kiln is down](/notifications).

## Change the panel URL

Prepare DNS and HTTPS first. Set `KILN_URL` to the address people use, such as `https://hearth.example.com`. Check sign-in, CLI profiles, Relay connectivity and GitHub callbacks. Register passkeys again on the new host.

For lost access, see [recovery from the host](https://github.com/kiln-site/kiln/blob/main/docs/kiln-settings.md#without-the-page).

## Private networks

In **Kiln → Info → Settings**, search for `KILN_RELAY_NETWORK_POOL`. The default,
`auto`, respects custom Docker address pools. Otherwise Kiln uses
`10.64.0.0/12` for up to 4,096 private /24 networks per Relay. Each App
and each plain Compose network uses its own subnet. A rolling deployment
can temporarily use more while both copies run.

Check **Relay → Info → Docker storage → Private networks** for available
capacity. To expand, enter a larger private range, such as `10.64.0.0/11`
for up to 8,192 networks. Check your LAN, cloud and VPN routes on every
Relay before saving. Kiln skips Docker networks and routes visible in the
host’s main IPv4 routing table. It reserves `10.128.0.0/10` for tunnels.

Saving applies to new networks as each Relay receives the setting. Existing
addresses stay in place. An explicit range overrides custom Docker pools
and stops new allocations when full. Clear the field to restore `auto`, or
enter `docker` to let Docker choose both addresses and subnet sizes.

Kiln falls back to Docker if the automatic range is full or the Relay
cannot read host routes. On Docker 29 and later it requests /24s from
the built-in pools. Older engines use Docker’s default sizes.
