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

## Limit the targets

Selecting a group saves its current members. Add new members to the schedule separately. Limit each step to compatible targets. Commands go to the game console or a shell in the database or selected App service.

Relays run saved schedules even while Hearth is offline. Check existing results before repeating a run.
