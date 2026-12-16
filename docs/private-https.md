# Private HTTPS for Apps

Use this when a web App should be reachable by its tunnel name, such as
`https://notes.kiln`. The client must be on the tailnet, accept its DNS and
subnet routes, and have access to the gateway. No public DNS or host port
is needed. Existing public routes and port mappings stay as they are.

## Approve a tunnel for private HTTPS

Platform admins approve a tunnel’s TLDs when they create it. If a Relay
Creator sets up a tunnel, a platform admin must open the tunnel’s **Info**
page, select **Approve private HTTPS** and review the exact list of TLDs.
Only admins can change the list afterward. Raw connections work without
approval.

Reserve those names for this tunnel. Anyone who can connect and name an
App there can request certificates that every device trusting this Hearth
will accept. Avoid suffixes already in use on home or work networks.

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

To add `notes.test` to that same App, add `test` under **Info → TLDs** on
the tunnel, then add the alias under **Connected**. This reuses its
Tailscale login, gateway and subnet. Generated names use the first TLD.
Check that the client accepts the updated split DNS.

## Trust once per Hearth on each device

Open **Infrastructure → Tunnels → Device setup** or the info button in the
**Private HTTPS** rail on any tunnel’s **Info** page. The guide suggests
Desktop, iPhone / iPad or Android. Switch tabs to set up another device.
The rail also offers direct downloads.

On the computer where you browse, run `kiln tunnel trust`. Interactive
sign-in and connect also offer setup. Compare the Hearth URL and SHA-256
fingerprint with your administrator before approving. Press Enter to skip.
**Only install this root if you trust the Hearth operator to certify any
HTTPS site.** The same root covers all tunnels on this installation,
including tunnels and private suffixes added later. Device trust never
grants access to another user's tailnet or Apps.

**Upgrading from per-tunnel roots** requires one new approval per device.
Tunnels owned by active platform admins are approved during the upgrade.
Review and approve other tunnels before their existing certificates expire.
The DNS worker replaces chains as approved gateways come online. Check each
private URL, then remove obsolete **Kiln tunnel** roots and profiles.
Installing a **Kiln Hearth** root is a separate trust decision.

- macOS adds TLS trust to your login keychain. Windows uses the current user's
  Trusted Root Certification Authorities store.
- Debian and Ubuntu install the root for all users through
  `update-ca-certificates`, asking for sudo when needed.
- Restart the browser if needed. Browsers with separate stores may require
  importing the same root there.

Signing out or deleting a tunnel leaves trust in place. A different Hearth
or a replacement root requires a new approval. `kiln tunnel trust --check`
reports the local status without prompting and exits 1 for a missing or
denied root. Review a denied root in Keychain Access. JSON and non-interactive
runs never install anything. Trust commands leave Tailscale settings alone.

To retire a root, match the fingerprint in Keychain Access or Windows
Certificate Manager and remove that certificate. On Debian or Ubuntu,
remove its `kiln-<root-id>-<SHA256 without colons>.crt` file from
`/usr/local/share/ca-certificates/` and run `sudo update-ca-certificates --fresh`.
Remove any separate browser copies too.

To test just one request without changing the device's trust store:

```sh
kiln tunnel trust --pem > tunnel.crt
curl --cacert tunnel.crt https://notes.kiln
```

After installation, run `kiln tunnel check notes.kiln` and open the URL.
The check uses curl with certificate and hostname verification. If DNS
fails, inspect the gateway and tailnet settings. If TLS fails, check the
root and hostname. A 502 usually means the service, port or protocol is
wrong. The service must listen on the container network interface.

## Set up a phone

Connect Tailscale, then sign in to your normal HTTPS Hearth address **on
the phone**. Open **Infrastructure → Tunnels → Device setup** and check
the fingerprint before installing.

An agent can run `kiln tunnel trust --links --json` without checking its own
trust store. Share the `hearth` URL and `root.fingerprint`. Use
`root.links.apple` or `root.links.android` for a direct download, or
`root.links.hearth` for the tunnel Info page. Supply a tunnel ID before
`--links` to choose a tunnel the recipient can see. Access is checked at
download time. Links contain no credentials. A null `root` means there is
no visible tunnel or Hearth hasn't issued its first HTTPS certificate yet.

### iPhone and iPad

1. In Safari, tap **Apple profile**, then **Allow**.
2. Open **Settings → Profile Downloaded**. Confirm the Hearth root ID and
   certificate, tap **Install**, and enter your passcode on the device.
3. Open **Settings → General → About → Certificate Trust Settings**.
   Enable full trust for **Kiln Hearth <root-id>** and confirm. Even a signed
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
certificate policy. The signer never replaces Hearth's HTTPS root.

## What gets trusted

Hearth creates one ten-year root when it first issues a private HTTPS
certificate. It encrypts the root key and a separate intermediate key per
tunnel suffix in its database. Each intermediate is restricted to names
below its own suffix. Hearth issues only for saved App names and refuses
publicly delegated domains such as `.dev` and `.app`. Choose a private
suffix such as `.internal`, `.test` or `.kiln`. New TLDs cannot overlap another
tunnel’s suffixes. Existing overlaps pause HTTPS issuance on the affected
tunnels until an admin removes the conflict. Raw DNS keeps working.

The Hearth root itself has no DNS name restriction. Anyone with its signing
key could certify public sites too. Protect both the database and Hearth's
encryption secrets. A platform backup and its recovery code together
give the same signing power. Store them separately. Keep each installation's
identity separate, plan replacement before expiry and remove old roots on
every device when retiring Hearth. A registered domain with publicly trusted
certificates and DNS validation can avoid installing a private root.

The App's Relay gets a 90-day leaf certificate and key for each service
and suffix, along with the public intermediate. It selects the correct
chain by hostname. A dedicated proxy holds the tunnel
address and forwards HTTPS on 443 to the selected HTTP port over the App's
Docker network. Hearth checks renewal through its DNS worker every two
weeks and retries failed writes. Names, deployments and leaf renewals
do not require another trust installation. Removing a name withdraws it
from the proxy and DNS. It does not revoke previously issued certificates.
