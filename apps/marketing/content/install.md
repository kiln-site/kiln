# Install Kiln

One machine runs Hearth, its database, cache and the first Relay.

## Prepare the host

Allow at least 2 GB RAM, preferably 4 GB plus room for workloads. On Linux the installer offers to install Docker. On macOS start Docker Desktop first.

```sh
curl -fsSL https://kiln.site/install | sh
```

Add `-s -- --no-telemetry --no-host-files` after `sh` to [disable reporting](/telemetry) and skip mounting the host filesystem. By default, Relay file editors can change files on the machine.

## Choose an address

| Proxy | Setup |
| --- | --- |
| Traefik | Point a domain at the host or accept the public IP. Allow inbound TCP 80 and 443 for HTTPS. |
| Coolify | Give its proxy a domain for Hearth. App domains need Kiln's own Traefik. |
| None | Route your existing HTTPS proxy to Hearth on port 3000. |

With DNS in place, give the installer your hostname.

```sh
curl -fsSL https://kiln.site/install | sh -s -- --url https://hearth.example.com
```

Hearth also listens on port 3000 behind the proxy. Restrict direct access. For an existing proxy, see [proxy and port options](https://github.com/kiln-site/kiln/blob/main/docs/self-hosting.md#install).

## Finish setup

1. Open the printed setup link privately and create the platform administrator.
2. Save Kiln’s recovery code privately, separate from backups. You’ll need both to restore Hearth.
3. Check **Infrastructure → Relays** for the first Relay. No second install is needed on this machine.
4. Save a [platform backup](/backups) off the host. Keep the `kiln-relay-data` volume.

For a failed step, read `$HOME/kiln-install.log` privately. Rerunning the installer on an existing machine keeps its data and can replace the Relay container. Change saved [settings](/settings) in Hearth.
