# Hearth feature guide

When a CLI command covers only part of a task, tell the user what you can do,
which screen finishes the job and how to verify it. Use their Hearth origin
with the paths below. Check the active profile before linking. Pages and actions
depend on permissions, platform settings and the Relay. Have the user enter
provider secrets directly in Hearth. Never ask them to paste a token into chat.

## Connect Cloudflare for public DNS

1. Open **Infrastructure → Domains** (`/infra/domains`) → **Connect Cloudflare**.
   Use a Cloudflare **API token** scoped to the intended zones with **Zone Read**
   and **DNS Edit**. A global API key is unnecessary.
2. Name the connection, enter the token, and check which zones Hearth discovers.
   Review the scope before saving. Kiln can manage web route records in zones
   the token reaches. Select vanity domains and a default only where generated
   names are wanted. Personal connections belong to their creator. An admin
   can provide shared vanity domains through a Kiln-owned connection.
3. Add the hostname under the instance's **Network** page or use
   [domain commands](networking.md). Verify DNS, proxy mode, certificate and
   target separately. Leave game join addresses DNS-only. For external DNS,
   follow Hearth's record instructions at the DNS provider instead.

`kiln domains sync <id>` updates existing managed records. It cannot connect
a token, claim an external record or configure a Cloudflare Tunnel.

## Create a private Tailscale tunnel

Kiln tunnels join a Tailscale tailnet. They are separate from public DNS,
published ports and Cloudflare proxying.

1. Open **Infrastructure → Tunnels** (`/infra/tunnels`) → **Add tunnel**.
   Choose the tunnel Brick, name and a unique private top-level domain.
   Avoid overlaps with public domains. This affects the tailnet's split DNS.
2. Administrators can reuse a login from an active tunnel they own. Each
   tunnel stores a separate copy. Rotate both when the credential changes.
   For a new client, use **What the OAuth client needs**. Supply the client
   ID, client secret and device tag (default `tag:kiln`). The form calls for
   Write on General → DNS, Devices → Core, Devices → Routes and Keys → Auth Keys.
   Scope Core and Auth Keys to that tag. A one-time device key cannot supply
   the credentials needed for new gateways.
3. Creating a tunnel alone starts no gateway. Use **Connected → Connect** for
   game servers or databases. Connect an App **service** from the App's
   **Network** page. For a web App, add a Tunnel route, choose **Private
   HTTPS only** and set the internal HTTP port. See
   [client trust](networking.md#private-https-for-apps). Kiln creates a gateway
   on each participating Relay and removes it when its last member leaves.
4. Check `kiln tunnels list` and `kiln info <tunnel-id>`. Inspect gateway
   logs and state by gateway ID. From an authorized tailnet device, verify
   private DNS and the service's actual port. Review tailnet access rules
   and existing public routes separately. A private connection does not
   remove public exposure.

Use the tunnel's **Info** page to manage domains and its Tailscale login.
Add a private TLD there and an alias under **Connected** to reuse the same
login and gateway. The **Private HTTPS** rail has direct downloads. Open
its info button or **Tunnels → Device setup** for the fingerprint and
device steps. Each device trusts this Hearth once across all its tunnels.
Its **Connected**, **Logs** and **Terminal** pages help inspect members and
gateways. Use Hearth for creation, login changes and disconnection.

## Where else to look

| Task                     | Hearth entry point and CLI boundary                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Inventory and health     | **Infrastructure → Overview**, **Instances** and **Groups** show topology, state and resource use. Use [instance commands](instances.md) for inventory and changes.                                                                                                                                                                                                                          |
| Connect GitHub           | **Infrastructure → Sources → Add source** (`/infra/sources`). Authorize the GitHub App on the intended account or organization and repositories. Verify with `kiln sources repos <source-id>`.                                                                                                                                                                                               |
| Private registries       | **Infrastructure → Registries** (`/infra/registries`) saves logins that Apps pull private images with. An App's **Configure** dialog picks them. Use `kiln registries` for the same. See [Apps](apps.md#private-images).                                                                                                                                                                     |
| App rollout and rollback | **Infrastructure → Deployments** (`/infra/deployments`) and the App's deployment history show builds and revisions. Check queued work and redeploy a selected commit there. `kiln deploy` alone does not select an older commit.                                                                                                                                                             |
| App settings             | An App's source, environment, service configuration, mounts, routes, files, logs and terminal live on its pages. See [Apps](apps.md) for CLI equivalents and settings owned by a Kiln file.                                                                                                                                                                                                  |
| Game servers             | **Game Servers** → a server → **Startup**, **Console**, **Network**, **Files**, **Info**, **Logs** or **Terminal**. Game console messages and container shell commands are different operations.                                                                                                                                                                                             |
| Files and databases      | Use **Files** for search, editing, sharing logs, and inspecting NBT and SQLite files. Review sensitive content before sharing. For a managed database use **Viewer**, **Network** and **Info** for data, connections and settings. Keep credentials private. See [database CLI limits](databases.md).                                                                                        |
| Relay administration     | **Infrastructure → Relays** for pairing, resources, host files, volumes, logs and terminals. **Info** includes proxy settings and opens the Relay database in Files. **Desktop** requires a supported host (Linux X11 or macOS Screen Sharing). Check Relay access before opening a session. See [Relays](relays.md).                                                                        |
| Stored variables         | **Kiln → Variables** (`/variables`) for values, scope, usage and rotation. Configure per-deploy references in the App's environment. `kiln variables list` shows references and notes. Never put secrets in notes.                                                                                                                                                                           |
| Tasks and sync           | **Automations → Schedules** for timed command, power, backup and wait steps. Each schedule shows its next run. **History** shows results. **Sync** copies repository files into game servers, Apps or mounted Relay host files, separately from deployment on push.                                                                                                                          |
| Resilience               | **Backups → Destinations** configures S3-compatible storage. Check **Settings** for policy and **Runs** for outcomes. See [backups](backups.md) for CLI actions and recovery limits.                                                                                                                                                                                                         |
| Access                   | **Access** (`/access`) for invitations, assignments and presets. **Settings → Account** for password, two-factor sign-in, passkeys and session or CLI access. Account rights still limit full-access CLI links.                                                                                                                                                                              |
| Monitoring               | **Activity** for audit history, **Deployments**, **Backups → Runs** or **Automations → History** for task progress, **Notifications** for the inbox. Check **Settings → Notifications** for personal preferences, including release and overdue backup notices for platform admins.                                                                                                          |
| Security                 | **Kiln → Platform admin → Security** (`/kiln/security`) shows platform admins vulnerability findings for hosts and images, affected packages and available fixes. Check an instance’s **Info** for its verdict. Keep the recovery code private.                                                                                                                                              |
| Platform                 | **Kiln → Dashboard** (`/dashboard`) shows favorites, deployments and recent pages. Under **Platform admin**, open **System** (`/kiln/system`) for services, logs, terminal and database viewer. **Users**, **Security**, **Policies** and **Settings** are separate admin pages. Use **Updates** (`/infra/updates`) for Hearth and Relay releases. `kiln update` updates only the local CLI. |
| Preferences              | **Settings → Appearance** and **Files** control the theme, download prompts and compression.                                                                                                                                                                                                                                                                                                 |
