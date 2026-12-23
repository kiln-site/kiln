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

Kiln can't send you anything while it's down, so have a monitor outside it do that:

1. Create a check with a monitor that waits for a heartbeat, such as [Healthchecks.io](https://healthchecks.io), a **Push** monitor in Uptime Kuma, or a heartbeat in Better Stack. Have it expect one every minute, and allow about ten minutes for updates and restarts.
2. Copy the address it gives you.
3. As a platform admin, open **Kiln → Info → Settings** and save it as `KILN_HEARTBEAT_URL`.

Kiln then asks for that address every minute while it works, and the page shows whether that gets there. When it stops, the monitor tells you however you set it to, such as by email or text. Run a monitor of your own somewhere other than Kiln's machine, or they go down together.

## Read the inbox

Open the bell for recent events. Expand grouped updates to act on individual instances. A successful deployment can clear an earlier failure. Look in **Deployments** or **Activity** for the full history. Invitations and results of moves or copies always reach the inbox.

## Platform notifications

Platform admins can enable **Update available** and **Kiln backup overdue** under **Settings → Notifications → Kiln**. For an overdue backup, check **Backups → Runs** for a recent offsite copy.
