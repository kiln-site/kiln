# Uptime

See whether visitors can reach your Apps, checked from other Relays, and whether Hearth reaches each Relay.

## See what is up

Open **Monitoring**, under **Dashboard** when Kiln is selected in the sidebar, and choose **Uptime**. Every Relay is there, and every App with a domain, with its state, its uptime over the last 24 hours and 30 days, and how fast it answers. Each one's own **Info** page shows the same for it.

Nothing needs setting up. Once a minute, Hearth notes whether each Relay is connected, and up to three of your other Relays open the App's primary domain over HTTPS. This covers what a health check can't see from the inside: DNS, the certificate, the proxy and the network.

A Relay is down when Hearth couldn't reach it twice in a row. An App is down when more than half of those Relays can't reach it, twice in a row. One Relay with network trouble of its own doesn't alert you.

The percentages are the share of checks that passed. A single failed check doesn't count, and neither does time when Hearth wasn't running.

A Relay never checks its own Apps, since it can't tell whether anyone outside reaches them. With a single Relay, and none of [Kiln's to fill in](#choose-which-relays-check), they show as **Not covered** and you aren't alerted when they can't be reached. Add a second Relay, on another network if you can, to cover them. [Health checks](/deployments) work either way.

## Change how an App is checked

Open the App's settings from **Monitoring → Uptime** or its **Uptime** card on **Info**:

- **Path**: check a page that proves the App works, such as `/healthz`. Whoever runs a Relay that checks it can see the path, so don't put a secret in it.
- **Expected status**: accept only this one. Otherwise any answer below 500 passes.
- **How often**, and how many failed checks in a row count as down. Left at their defaults, they follow the settings of the App's owner.

Turn checks off there to opt an App out. A stopped App is paused, which doesn't count as downtime.

## Choose which Relays check

Your Apps are checked by your own Relays, never by another customer's, and yours never check anyone else's Apps. Under **Monitoring → Settings**, choose for all the Apps you own:

- **Other Relays per App**: how many Relays besides an App's own check it, from one to five.
- **Let Kiln's Relays fill in**: when you have too few, Relays that this Kiln's administrators share check for the rest. Turn it off to use only your own.
- **Check every** and **Down after**: the defaults for Apps without their own.

**Use this Relay for uptime checks** is on when you add a Relay. Turn it off while you confirm the Relay, or later with **Configure** on its **Info** page. The Relay then checks no Apps.

### Share a Relay

Administrators can turn on **Check other people's Apps too** in the **Configure** dialog of a Relay that they or Kiln own. It then fills in for people with too few Relays. It's off until you turn it on.

## Hear about it

When an App or a Relay goes down, Kiln [opens an alert](/notifications) and tells you, and again when it's back. Choose channels under **Settings → Notifications**, or for just one under its **Info → Notifications**.

Hearth starts the checks, so nothing is checked while Hearth itself is down. Point a monitor outside your network at Hearth to hear about that.
