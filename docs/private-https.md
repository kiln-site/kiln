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

## Set up a phone

Connect Tailscale, then sign in to your normal HTTPS Hearth address **on
the phone**. Open **Infrastructure → Tunnels → your tunnel → Info → Private
HTTPS**. The downloads require access to that tunnel. Check the root's
SHA-256 fingerprint with your administrator before enabling trust.

An agent can run `kiln tunnel trust <tunnel-id> --links` and share the
links and fingerprint. Omit the ID for all HTTPS tunnels. This works even
on a host without a supported certificate store. With `--json`, `hearth`
links to the list and each tunnel has `links.hearth`, `links.apple` and
`links.android`. The links contain no login token.

### iPhone and iPad

1. In Safari, tap **Apple profile**, then **Allow**.
2. Open **Settings → Profile Downloaded**. Confirm the tunnel ID and
   certificate, tap **Install**, and enter your passcode on the device.
3. Open **Settings → General → About → Certificate Trust Settings**.
   Enable full trust for **Kiln tunnel <id>** and confirm. Even a signed
   profile needs [this step](https://support.apple.com/en-us/102390).
4. Open the private HTTPS address in a new Safari tab.

To undo setup, turn off full trust, then go to **General → VPN & Device
Management**, choose the matching Kiln profile and tap **Remove Profile**.

### Android

Download **Android certificate**. In Settings, search for **Install a
certificate** (often under Security & privacy → More security settings →
Encryption & credentials). Choose **CA certificate**, confirm and select
the downloaded `.crt`. Test in Chrome. Some apps ignore user-installed
roots. To undo, remove just that CA under user credentials or trusted
credentials. Menu names vary by device.

### Optional Apple profile signing

Hearth normally serves an unsigned profile over authenticated HTTPS.
An operator can set `KILN_PROFILE_SIGNING_FILE` to a protected file readable
by Hearth. Supply a PEM bundle with a dedicated profile signing certificate,
its intermediates and the matching unencrypted RSA or EC private key.
Only use an identity authorized to sign profiles for this deployment.
Keep the file out of source control and backups of public assets.

In a [standard installation](self-hosting.md), place the bundle at
`profile-signing/identity.pem` in the existing `kiln-hearth-data` volume.
Keep a separate protected copy. Platform backups exclude this volume.
To install or renew the bundle, run the following on the host with the
PEM file in the current directory. If you used `--namespace`, prefix the
container and volume names with `<namespace>-`. The command uses Hearth's
own Node runtime as UID 65532 and replaces the file atomically.

```sh
docker exec -i kiln-hearth /nodejs/bin/node -e '
  const fs = require("node:fs")
  const pem = fs.readFileSync(0)
  if (!pem.length) throw new Error("Empty signing bundle")
  const dir = "/var/lib/kiln/profile-signing"
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  fs.chmodSync(dir, 0o700)
  const tmp = dir + "/" + crypto.randomUUID()
  fs.writeFileSync(tmp, pem, { flag: "wx", mode: 0o400 })
  fs.renameSync(tmp, dir + "/identity.pem")
' < identity.pem
```

For initial setup, set the platform Relay's
`KILN_PROFILE_SIGNING_FILE=/var/lib/kiln/profile-signing/identity.pem`
and recreate the Relay with the updated environment. This is the path
**inside Hearth**. With a standalone Hearth, mount the directory read-only
and set the variable on Hearth instead. Renew before expiry. Hearth reads
the file on each Apple download.

Hearth signs the single-root profile locally using CMS and SHA-256. A
missing or invalid configured bundle fails the Apple download. The
Android and PEM downloads do not need the signer. A valid signature
protects the file. Whether a device recognizes the signer depends on its
certificate policy. The signer never replaces the tunnel's HTTPS root.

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
