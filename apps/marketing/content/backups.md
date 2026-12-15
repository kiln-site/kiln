# Create backups

Keep a recoverable copy outside the machine that runs the workload.

## Choose a destination

In **Backups → Destinations**, choose **New destination → Backup → S3 compatible**. Configure storage with its endpoint, bucket, region and credentials. Check access. Local storage shares the Relay's failure risk.

## Run a backup

Open **Backups → New Backup**. Name the backup, select targets, choose a mode and destination, then **Create backup**. Follow the job under **Runs** until it completes.

```walkthrough
backup
```

```sh
kiln backups targets
kiln backups create server '<server-id>' --storage local --mode full
kiln backups list '<server-id>'
```

This example saves locally. For offsite storage, replace `local` with a destination ID. Record the completed backup UUID. Treat temporary download links like credentials.

Choose a [tag](/tags) in the target picker to back up its current members once. Tap the tag icon on a completed backup to label it. In **Runs → Tag retention**, choose a tag and set how many days to keep matching backups.

## Check coverage

| Target | What to protect |
| --- | --- |
| Game server | Files, with full or incremental snapshots. Flush saves before a live copy. |
| App | Each volume separately. Save App settings and databases separately. |
| Database | MySQL, MariaDB and PostgreSQL support dumps. Redis and Valkey have no Kiln backup, including on deletion. |
| Kiln | A full platform bundle. Save the recovery code separately. |

`--stopped` on a volume or App stops every App using that data temporarily. Plan for downtime.

## Keep copies

Set retention and exclusions in **Settings**. Count, age and size limits apply together. Kiln keeps the newest backup and final-deletion backups. [Schedule backups](/schedules), check the latest successful run and [test a restore](/restore).
Use `kiln backups sync` to reconcile missing catalog entries. A [duplicate](/moves) can link full archives on S3 across Relays. Local archives require the same Relay. A link shares the archive.

For incremental backups on S3, save the destination password privately for [recovery without Kiln](https://github.com/kiln-site/kiln/blob/main/docs/backups.md#opening-a-backup-without-kiln).
