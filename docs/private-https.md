# Private HTTPS for Apps

Use this when a web App should be reachable by its tunnel name, such as
`https://notes.kiln`. The client must be on the tailnet, accept its DNS and
subnet routes, and have access to the gateway. No public DNS or host port
is needed. Existing public routes and port mappings stay as they are.

## Connect a service

In the App's **Network** tab, add a **Tunnel** route. Enter a name under a
tunnel domain, choose the service, enable **Private HTTPS only**, and enter
the port where the service speaks HTTP inside its container. Leave the
switch off to connect every listening port directly. Disconnect before
changing an existing service between those modes.

Or use the CLI. Replace the IDs and port with yours. Use the first domain
from `kiln info` and add `--service web` for a Compose service named web.

```sh
kiln tunnels list
kiln info <tunnel-id>
kiln apps list
kiln tunnel connect <tunnel-id> <app-id> --https notes.kiln --port 3000
```

Check `kiln domains list <app-id>` and `kiln ports list <app-id>` before
calling an existing App private. Remove unwanted public exposure separately.

## Trust once on each client

On the device where you browse, run `kiln tunnel trust`. Kiln finds the
HTTPS tunnels on the selected Hearth, checks the local certificate store
and asks separately about each missing root. Press Enter to skip a root.
Use `kiln tunnel trust <tunnel-id>` to set up a single tunnel.

Check the Hearth address and suffixes before approving. Compare the SHA-256
fingerprint with **Info → Private HTTPS** in Hearth or ask the administrator.
A trusted root grants authority to issue certificates. Only trust a Hearth
you control or trust to manage those names. You can also download the root
from that page for devices without the CLI.

- macOS adds TLS trust to your login keychain. Windows uses the current user's
  Trusted Root Certification Authorities store.
- Debian and Ubuntu install the root for all users through
  `update-ca-certificates`, asking for sudo when needed.
- Restart the browser if needed. Browsers with separate stores may require
  importing the same root there.

Interactive sign-in checks all tunnels. Connecting a private HTTPS route
checks that tunnel on the device running the command. You only need to
approve a given root once. New Apps and leaf renewals reuse that trust.
If another tunnel is added elsewhere, run `kiln tunnel trust` again or wait
until your next sign-in. There is no background sync. Replaced roots need
fresh approval. Signing out does not remove trust.

`kiln tunnel trust --check` reports missing or denied roots without prompting
and exits 1 for either. Kiln respects explicit denial. Review a `denied`
root in Keychain Access. JSON and non-interactive runs are
read-only. Trust setup does not change Tailscale DNS or subnet routing.

To retire a root, match the fingerprint in Keychain Access or Windows
Certificate Manager and remove that certificate. On Debian or Ubuntu,
remove its `kiln-<tunnel-id>-<SHA256 without colons>.crt` file from
`/usr/local/share/ca-certificates/` and run `sudo update-ca-certificates --fresh`.
Remove any separate browser copies too.

To test just one request without changing the device's trust store:

```sh
kiln tunnel trust <tunnel-id> --pem > tunnel.crt
curl --cacert tunnel.crt https://notes.kiln
```

After installation, run `kiln tunnel check notes.kiln` and open the URL.
The check uses curl with certificate and hostname verification. If DNS
fails, inspect the gateway and tailnet settings. If TLS fails, check the
root and hostname. A 502 usually means the service, port or protocol is
wrong. The service must listen on the container network interface.

## What gets trusted

Each tunnel gets one root on first HTTPS use. Hearth discards the root
private key and keeps an encrypted signing key for a constrained
intermediate. That intermediate can sign for names under the tunnel's
original suffixes. Choose all suffixes before enabling HTTPS. Use private suffixes such as
`lab.internal`, `home.arpa` or `kiln`. Kiln checks the public suffix list and
refuses publicly delegated domains, including `.dev` and `.app`. For a
registered domain you own, a public certificate obtained with DNS validation
can avoid installing a CA on each device. A new
suffix outside that set needs another tunnel. The authority lasts ten
years. Plan to replace the tunnel and distribute its new root before then.
Back up Hearth's encryption secrets alongside its database. Without them a
restore cannot recover the signing key, so clients need a new tunnel root.
Remove the old root from client devices when retiring a tunnel.

The gateway's Relay gets a separate 90-day certificate and key for each
service, covering its name and aliases. A dedicated proxy holds the tunnel
address and forwards HTTPS on 443 to the selected HTTP port over the App's
Docker network. Hearth checks renewal through its DNS worker every two
weeks and retries failed writes. Names, deployments and leaf renewals
do not require another trust installation. Removing a name withdraws it
from the proxy and DNS. It does not revoke previously issued certificates.
