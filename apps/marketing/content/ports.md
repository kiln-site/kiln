# Ports and join addresses

Publish only the TCP or UDP ports your clients need.

## Invite players

Copy the address under **Game Server → Network**. Use a generated address or an allowed vanity name. Keep game DNS records DNS-only. Check the router and firewall against the public port.

```sh
kiln ports list '<server-id>'
kiln domains add '<server-id>'
kiln domains list '<server-id>'
```

## Add voice chat

For a plugin listening on UDP 24454, let the Relay pick an available public port. A running game server can restart.

```sh
kiln ports add '<server-id>' --name Voice --internal 24454 --protocol udp
kiln ports list '<server-id>'
```

Configure the plugin and clients with the assigned address. Only custom game ports can be removed.

## Publish an App port

Prefer a [web route](/domains) for HTTPS. For direct TCP access, map public 8080 to container 80 and deploy.

```sh
kiln ports add '<app-id>' --internal 80 --public 8080
kiln deploy '<app-id>'
```

Publish UDP separately. Edit ports owned by Compose or a Kiln file in that file. Use the port ID from the list for `ports update` or `ports remove`.
