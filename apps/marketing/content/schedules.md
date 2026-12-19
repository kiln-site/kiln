# Schedules

Run commands, power actions and backups on a timer.

## Back up a world nightly

1. Open **Automations → Schedules**. Name the schedule `Nightly survival` and choose the Paper game server.
2. Set a daily preset or enter `0 3 * * *` for 03:00 UTC.
3. Add a **Command** step with `save-all flush`, a **Wait** step of 10 seconds, then a **Backup** step to your remote destination.
4. Leave **Continue on failure** off. Save the schedule and check **Next** on its row. Use **Run now** once and verify **History** and **Backups → Runs**.

Choose a tag under **Targets** for a [nightly backup that follows a tag](/tags). New matches join automatically. You can save it before the first instance joins.

## Check the time

Custom cron uses UTC. Presets convert local time to UTC when saved. Hover over **Next** for the time in your browser’s time zone. Check it after daylight saving changes.

## See upcoming runs

Open **Automations → Calendar** to compare schedules in your browser’s time zone. The strip starts at the current hour. Each tile covers one hour. The brightest tile marks the next run, and lighter shading marks later runs. Hover over or tap a shaded tile to see the first scheduled time in that hour.

Use the arrows to browse future 24-hour blocks and **Now** to return. **Next run** always shows the next time reported by Hearth or the Relay, even outside the visible block. Select a schedule name to open its **History**. Manage or pause schedules under **Schedules**.

## Limit the targets

Selecting a group saves its current members. Add new members to the schedule separately. Limit each step to compatible targets. Commands go to the game console or a shell in the database or selected App service.

Relays run saved schedules even while Hearth is offline. Check existing results before repeating a run.
