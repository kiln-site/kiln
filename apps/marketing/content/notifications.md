# Notifications and alerts

Choose which events reach you and where they appear.

## Set personal preferences

Open **Settings → Notifications**. Choose channels per event and use **Whose instances** to narrow the scope. To silence one noisy App, use **Info → Notifications** on that App.

For example, choose **In Kiln** for **Deployments** and enable **Push** for **Vulnerability reports**. Allow notifications in your browser.

## Hear when something breaks

Kiln opens an alert when an instance needs you, and closes it when it's over:

- **Health**: an App or database fails its health check, or an instance is down and nobody stopped it. It has to last a minute, so a quick restart doesn't alert you.
- **Failed deployments**: its newest deployment failed.
- **Failed backups**: its newest backup, or one of its copies, failed.

Open alerts are on your **Dashboard**. When an instance recovers, Kiln tells you that too, and for how long it was down. Stopping an instance yourself never alerts anyone.

Without a health check, Kiln only knows whether an App or database is running. Set one for an App under **Info → Container → Health**.

## Read the inbox

Open the bell for recent events. Expand grouped updates to act on individual instances. A successful deployment can clear an earlier failure. Look in **Deployments** or **Activity** for the full history. Invitations and results of moves or copies always reach the inbox.

## Platform notifications

Platform admins can enable **Update available** and **Kiln backup overdue** under **Settings → Notifications → Kiln**. For an overdue backup, check **Backups → Runs** for a recent offsite copy.
