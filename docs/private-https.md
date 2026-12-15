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

Run `kiln tunnel trust <tunnel-id>` on the device that will open the page.
You can also download the public root from the tunnel’s **Info → Private HTTPS** section in Hearth.
The CLI displays the root fingerprint and commands to install or remove the
public certificate. It changes no trust settings itself. Compare the
SHA-256 fingerprint with the tunnel administrator's copy before installing.
Trusting a root gives it authority on that device. Only install roots
from a Hearth you trust. Restart the browser if needed. Browsers with
a separate trust store may need the same root imported there.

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
