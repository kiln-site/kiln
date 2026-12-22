# Uptime

See whether visitors can reach your Apps, checked from other Relays.

## See what is up

Open **Monitoring → Uptime**. Every App with a domain is there, with its state, its uptime over 24 hours, 7 days and 30 days, and how fast it answers. An App's own **Info** page shows the same for that App.

Nothing needs setting up. Once a minute, up to three other Relays in this Kiln open the App's primary domain over HTTPS. This covers what a health check can't see from the inside: DNS, the certificate, the proxy and the network.

An App is down when more than half of those Relays can't reach it, twice in a row. One Relay with network trouble of its own doesn't alert you.

With a single Relay, Kiln checks from that one. It then can't tell you about trouble between your host and the internet, so add a second Relay on another network when that matters.

## Change how an App is checked

Open the App's settings from **Monitoring → Uptime** or its **Uptime** card on **Info**:

- **Path**: check a page that proves the App works, such as `/healthz`.
- **Expected status**: accept only this one. Otherwise any answer below 500 passes.
- **How often**, and how many failed checks in a row count as down.

Turn checks off there to opt an App out. A stopped App is paused, which doesn't count as downtime.

## Choose which Relays check

Relays check for each other, whoever owns them. **Use this Relay for uptime checks** is on when you add a Relay. Turn it off while you confirm the Relay, or later with **Configure** on its **Info** page.

The Relay then stops checking other Relays' Apps. It checks its own only if no other Relay can.

## Hear about it

When an App goes down, Kiln [opens an alert](/notifications) and tells you, and again when it's back. Choose channels under **Settings → Notifications**, or for one App under **Info → Notifications**.

Hearth starts the checks, so nothing is checked while Hearth itself is down. Point a monitor outside your network at Hearth to hear about that.
