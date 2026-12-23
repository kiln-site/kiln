# Addresses and ports

For Cloudflare token setup and Tailscale membership see the
[Hearth guide](hearth.md) or run `kiln skill show hearth`.

`kiln domains list <id>` shows names, purpose, routes, primary address,
DNS, proxy state, certificate and errors. An `unrouted` generated name
is not a working web address. Verify the target service and listening port.
`kiln ports list <id>` shows published ports for game servers and Apps.

## Private HTTPS for Apps

For an authenticated Tailscale tunnel, use the first suffix shown by
`kiln info`. Deploy the App without a public web route or published port.
Use its internal HTTP port and add `--service web` for a Compose service
named web. Disconnect an existing all-ports membership in Hearth first.

```sh
kiln tunnels list
kiln info <tunnel-id>
kiln tunnel connect <tunnel-id> <app-id> --https notes.kiln --port 3000
kiln tunnel trust
kiln tunnel check notes.kiln
```

Run the last two commands on the device that will browse the App. Each
Hearth has one root for all its users, tunnels and private suffixes. Trust
it once per device. Adding a TLD to the same tunnel and giving a service
an alias under **Connected** reuses its gateway, login and device trust.
Each tailnet still needs its own access, DNS and subnet routes.

A tunnel created by a Relay Creator needs platform admin approval before
Hearth can issue HTTPS certificates. Ask the admin to review its TLDs on
**Tunnel → Info → Approve private HTTPS**. Raw connections work without
approval. Device trust is a separate step.

Sign-in and connect can offer setup at a terminal. Verify the SHA-256
fingerprint with the administrator. This root can certify any HTTPS site.
Only install it if you trust the operator. Never approve for someone else
without their permission. Upgrading from tunnel-specific roots requires
one new approval. Remove old roots after verifying the new setup.

For phones, use `kiln tunnel trust --links --json`. Share `hearth`
(**Tunnels → Device setup**), `root.fingerprint` and the right download
from `root.links.apple` or `root.links.android`. The links require a signed-in
viewer of the selected tunnel. Pass its ID before `--links` if the recipient
can only access certain tunnels. `root.tunnelId` selects that Info page
(`root.links.hearth`), while `root.id` identifies the Hearth CA. If `root`
is null, check tunnel visibility and connect the first HTTPS App. No
credentials travel in these URLs. The command skips the local trust store.

- iPhone or iPad · Open the Apple profile in Safari, install it in Settings
  and enable full trust under General → About → Certificate Trust Settings.
- Android · Download the certificate. In Settings, search for Install a
  certificate, choose CA certificate and select the file.

Verify from the phone on the tailnet. An agent’s own trust check only
tests the device running the command.

Use `kiln tunnel trust --check` for a read-only check (exit 1 if the root
is missing or denied). Kiln respects explicit denial. Review a `denied`
root in Keychain Access. JSON and non-interactive commands never install
certificates.
If a name resolves but times out, check subnet route acceptance on the client.
For one request without installing a root, use
`kiln tunnel trust --pem > tunnel.crt`, then
`curl --cacert tunnel.crt https://notes.kiln`. Verify the response body.
Check existing public routes and ports separately. Connecting a tunnel
leaves them unchanged.

## HTTP and DNS

```sh
kiln domains add <app-id> shop.example.com --port 3000 --primary
kiln domains add <app-id> shop.example.com --port 8080 --service api --path /api
kiln domains check <app-id> shop.example.com
kiln domains update <app-id> shop.example.com --path /api --no-strip-prefix
kiln domains primary <app-id> shop.example.com
```

- Web routes use container ports. Publishing a host port is usually
  unnecessary. For several paths, specify `--path` when updating, setting
  primary or removing with `kiln domains remove <id> <hostname>`.
- Check `kiln domains add --help` for redirects, www, HTTPS, labels,
  compression, path stripping and Cloudflare proxy options. Only toggle `--proxy` or
  `--no-proxy` for records Kiln manages. Review the entire hostname first.
  Change file-owned routes in the repository.
- After an address change, `kiln domains sync <id>` writes managed DNS for
  **one instance**. Check the Relay's advertised address first. Update
  external records separately. A successful sync doesn't prove HTTPS works.
- With bundled Traefik, `--defer-certificate` stages a name. `domains check`
  refreshes readiness without ordering. Use `kiln domains retry <id> <hostname>`
  when ready. `--force` can bypass DNS readiness and consume certificate
  attempts. Check aliases, DNS, proxy and HTTPS independently.

## Other endpoints

- Game servers use `kiln domains add <server-id>` for a generated join
  address or supply a permitted vanity name. Adding `--port` routes HTTP,
  for example a game map. Use `kiln ports add <server-id> --name Voice
--internal 24454 --protocol udp` for a game port. The Relay can pick
  the public port. A running server can restart. Remove only custom ports.
- Apps publish raw TCP or UDP with `kiln ports add <app-id> --internal 80
--public 8080`. Publish protocols separately. Apply at deployment.
  Use the Compose or Kiln file for ports it owns.
- Target `kiln ports update` or `kiln ports remove` by instance ID then
  port ID from the list, e.g. `8080-tcp` for an App.
- A database's first public name exposes it to the internet. Use only
  with explicit intent. Its names share a public port. Prefer a
  [private database connection](databases.md) where possible.
- For private tunnels, use `kiln tunnels list` and `kiln info <tunnel-id>`.
  A tunnel can have gateways on multiple Relays. Inspect each gateway
  separately for health and logs.
