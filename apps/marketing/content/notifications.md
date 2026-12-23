# Notifications and alerts

Choose which events reach you and where they appear.

## Set personal preferences

Open **Settings → Notifications**. Choose channels per event and use **Whose instances** to narrow the scope. To silence one noisy App, use **Info → Notifications** on that App.

For example, choose **In Kiln** for **Deployments** and enable **Push** for **Vulnerability reports**. Allow notifications in your browser.

## Hear when something breaks

Kiln opens an alert when an instance needs you, and closes it when it's over:

- **Health**: an App or database fails its health check, or an instance is down and nobody stopped it. It has to last a minute, so a quick restart doesn't alert you.
- **Uptime**: an App's public address stopped answering [other Relays](/uptime).
- **Failed deployments**: its newest deployment failed.
- **Failed backups**: its newest backup, or one of its copies, failed.
- **Failed schedules**: a [schedule](/schedules)'s newest run, or any action in it, failed.

Open alerts are on your **Dashboard**, and **Monitoring → Alerts** also keeps the ones that are over for 90 days. When an instance recovers, Kiln tells you that too, and for how long it was down. Stopping an instance yourself never alerts anyone.

Without a health check, Kiln only knows whether an App or database is running. Set one for an App under **Info → Container → Health**.

## Hear when Kiln itself breaks

Kiln watches itself too. These alerts go to whoever runs it, and **Monitoring → Alerts → Kiln** shows them apart from the ones about your instances:

- **Relay offline**: Hearth can't reach a Relay for two minutes. Everyone who can see the Relay hears this, and again when it's back.
- **Low disk space** and **Low memory**: a Relay's host has had less than a tenth of its disk space or memory left for five minutes. On large hosts, that's under 20 GiB of disk space or 2 GiB of memory.
- **Failed updates**: Hearth or a Relay couldn't be updated.
- **Failed Kiln backups**: a backup of Kiln itself, or of a volume no App owns, failed.
- **Stuck backup cleanup**: a Relay keeps failing to delete old backups, so they keep using storage.

Choose which you hear about under **Settings → Notifications → Kiln**, or for one Relay on its **Info** page.

## Hear when Kiln is down

Kiln can't send you anything while it's down, so something else has to notice. There are two ways, and they work well together.

### Relays watch Kiln

This is on by itself. The Relay that Hearth runs beside checks on it, and so do up to three others that platform admins own. When Kiln has stopped working for three minutes, they push that to the devices of platform admins. Updates and restarts don't count, unless Kiln hasn't come back after ten minutes.

1. Turn on push notifications on your phone or computer under **Settings → Notifications**.
2. As a platform admin, open **Kiln → Info → Settings** and find **Relays watch Kiln**. It shows which Relays watch and what each one sees.
3. Choose **Send a test**.

A Relay on another machine also notices when Kiln's address, certificate or proxy breaks, and when the machine Kiln runs on goes down. Once Kiln works again, it tells you how long it didn't, and **Monitoring → Alerts → Kiln** keeps that.

### Heartbeat

Use this if all of Kiln is on one machine, or to hear by email, text or phone call. A monitor outside Kiln waits for a sign of life every minute and tells you when it stops:

1. Create a check with a monitor that waits for a heartbeat, such as [Healthchecks.io](https://healthchecks.io), a **Push** monitor in Uptime Kuma, or a heartbeat in Better Stack. Have it expect one every minute, and allow about ten minutes for updates and restarts.
2. Copy the address it gives you.
3. As a platform admin, open **Kiln → Info → Settings** and save it as `KILN_HEARTBEAT_URL`.

The page shows whether the heartbeat arrives. If you run the monitor yourself, keep it off Kiln's machine, or they go down together.

## Send alerts to Discord

Platform admins can post alerts to a Discord channel. Everyone there sees them, whatever their access in Kiln:

1. In Discord, open **Edit Channel → Integrations → Webhooks**, select **New Webhook**, then **Copy Webhook URL**.
2. In Kiln, open **Monitoring → Alerts**, select **Add channel** and paste it.

Kiln posts a hello to show it works. Each alert is then one message, which Kiln edits when the alert is over, so the channel always shows what's still wrong. Discord doesn't notify anyone of an edit.

To send only some alerts, choose **Instances** or **Kiln** under **Alerts**. **Send test** in a channel's menu posts another message. If Discord stops accepting them, the channel shows why.

### Mention roles and people

Open the channel in Kiln and choose whom to mention under **Mentions**:

- **Critical**: an instance is down, unhealthy or unreachable, or a Relay is offline.
- **Warning**: everything else, such as a failed deployment or backup, or a Relay low on disk space.

Pick roles and people you saved before, or paste a new one's ID and name it. To get an ID, turn on **User Settings → Advanced → Developer Mode** in Discord, then right-click the role or person and copy it. **Edit** renames or deletes a saved one, in every channel. **Send test** names everyone you added without notifying them.

## Send alerts to a webhook

Paste any other HTTPS address in **Add channel** and Kiln posts alerts there as JSON. It has to be reachable from the internet: Kiln refuses private addresses.

```json
{
  "type": "alert.opened",
  "timestamp": "2026-12-23T09:21:00.000Z",
  "data": {
    "id": "5f0c6f0e-7b0b-4d57-9c39-0d5a3f1f2a11",
    "kind": "instance.unhealthy",
    "severity": "critical",
    "subject": "Storefront",
    "title": "Down",
    "detail": "Exited with code 137",
    "outcome": null,
    "resource": { "id": "k3v9x2m7q1ab", "kind": "app", "name": "Storefront" },
    "relay": { "id": "858b9c261d59", "name": "Frankfurt" },
    "openedAt": "2026-12-23T09:21:00.000Z",
    "resolvedAt": null,
    "url": "https://kiln.example.com/app/k3v9x2m7q1ab"
  }
}
```

- `type` is `alert.opened`, then `alert.resolved` for the same `data.id` once it's over. `webhook.test` is sent when you add the channel or select **Send test**.
- `severity` is `critical` or `warning`, as for Discord's mentions.
- `outcome` is `recovered`, or `ended` when it no longer applies, such as after you stop or delete the instance.
- `resource` and `relay` are `null` when the alert isn't about one.

Requests are signed as [Standard Webhooks](https://www.standardwebhooks.com) describes, so its libraries can verify them with the signing secret Kiln shows once, when you add the channel. A service that already checks signatures refuses the first message: set the secret there, then select **Send test**. Answer with any `2xx` status within 15 seconds. Kiln tries again for about a day and a half, with the same `webhook-id`, and stops sending alerts there if you answer `410`, until a **Send test** gets through.

## Read the inbox

Open the bell for recent events. Expand grouped updates to act on individual instances. A successful deployment can clear an earlier failure. Look in **Deployments** or **Activity** for the full history. Invitations and results of moves or copies always reach the inbox.

## Platform notifications

Platform admins can enable **Update available** and **Kiln backup overdue** under **Settings → Notifications → Kiln**. For an overdue backup, check **Backups → Runs** for a recent offsite copy.
