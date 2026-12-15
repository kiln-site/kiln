# Tailscale tunnels

Give tailnet devices a private route to selected services.

## Create a tunnel

1. Open **Infrastructure → Tunnels → Add tunnel**. Pick the Tailscale Brick and a unique private suffix, such as `lab.internal`. Avoid existing DNS zones.
2. Follow **What the OAuth client needs**. Scope the client to the device tag, typically `tag:kiln`. Enter the client ID and secret directly in Hearth.
3. Check the split DNS settings. Creating the tunnel alone starts no gateway.

```walkthrough
tunnel
```

## Connect an instance

Use **Connected → Connect** for a database or game server. For an App, open **Network** and choose a service. Check its generated name and aliases.

Kiln runs one gateway per participating Relay. Disconnecting its last member removes that gateway. In **Terminal**, choose a running gateway by Relay name and run `tailscale status` to inspect its connection.

## Use private HTTPS for a web App

On **Network**, add a **Tunnel** route such as `notes.lab.internal`. Choose **Private HTTPS only** and enter the service's internal HTTP port. The tunnel accepts HTTPS on port 443. With the switch off, the service connects directly on all its listening ports.

On each client device, run `kiln tunnel trust <tunnel-id>`. Verify the fingerprint with your administrator and follow the instructions to trust that tunnel's root once. Run `kiln tunnel check notes.lab.internal`, then open `https://notes.lab.internal`. For a browser with its own certificate store, import the same root there.

## Test privately

```sh
kiln tunnels list
kiln info '<tunnel-id>'
kiln logs '<gateway-id>' --limit 50
```

From an authorized device, resolve the private name and test the service port. Check tailnet access rules and gateway state. Existing public routes remain open until you remove them. Manage domains and Tailscale login under **Info**.
