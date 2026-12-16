# Platform settings

Manage one installation across Hearth and its Relays.

## Change a value

As a platform administrator, open **Kiln → Info → Settings**. For example, set `KILN_CLI_DEFAULT_ACCESS_DAYS` to `7` to change the default lifetime for new CLI links.

Saved values take precedence over initial environment variables. Clear a setting to return to its default. Restart components marked **Restart to apply**, including affected email, sign-in and telemetry services.

## Resolve differences

A Relay with its own environment value can differ. Review the named machines before choosing **Sync with the installation**. Confirm each Relay accepted the change.

## Change the panel URL

Prepare DNS and HTTPS first. Set `KILN_URL` to the address people use, such as `https://hearth.example.com`. Check sign-in, CLI profiles, Relay connectivity and GitHub callbacks. Register passkeys again on the new host.

For lost access, see [recovery from the host](https://github.com/kiln-site/kiln/blob/main/docs/kiln-settings.md#without-the-page).

## Private networks

In **Kiln → Info → Settings**, search for `KILN_RELAY_NETWORK_POOL`. The default
`10.64.0.0/12` gives each Relay space for up to 4,096 private networks. Each
network uses a /24. An App and its Compose project can each use one, and a
rolling deployment may need another while both copies run.

Check **Relay → Info → Docker storage → Private networks** for available
capacity. To expand, enter a larger private range, such as `10.64.0.0/11`
for up to 8,192 networks. Check your LAN, cloud and VPN routes on every
Relay before saving. Kiln skips Docker networks and routes visible in the
host’s main IPv4 routing table. It reserves `10.128.0.0/10` for tunnels.

Saving applies to new networks as each Relay receives the setting. Existing
addresses stay in place. Clear the field to restore the default or enter
`docker` to use Docker’s address pools. Relays without access to the host
routing table also use Docker’s pools. Docker 29 and later can allocate
/24s from those pools. Older engines use the sizes configured in Docker.
