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

## Read the inbox

Open the bell for recent events. Expand grouped updates to act on individual instances. A successful deployment can clear an earlier failure. Look in **Deployments** or **Activity** for the full history. Invitations and results of moves or copies always reach the inbox.

## Platform notifications

Platform admins can enable **Update available** and **Kiln backup overdue** under **Settings → Notifications → Kiln**. For an overdue backup, check **Backups → Runs** for a recent offsite copy.
