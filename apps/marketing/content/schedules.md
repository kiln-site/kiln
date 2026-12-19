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

## Compare runs on the calendar

Open **Automations → Calendar**. **Day** shows one tile per hour in your browser’s time zone. **Week** and **Month** show one tile per day. Select the date to jump to another period, use the arrows to step through periods, or choose **Today** to return. The white line shows the current time.

Blue means running, red means a failure or missed run, orange means upcoming, and green means success. A tile can show several colors. Hover over it or tap it to see the latest result of each kind and the first upcoming time. Stripes mark gaps before the available history. Older runs may be missing. The calendar groups runs by scheduled time and doesn’t show how long they took.

**Next run** shows the next upcoming time reported by Hearth or an up-to-date Relay, even outside the visible period. Select a schedule name to open its **History**. Manage or pause schedules under **Schedules**.

## Limit the targets

Selecting a group saves its current members. Add new members to the schedule separately. Limit each step to compatible targets. Commands go to the game console or a shell in the database or selected App service.

Relays run saved schedules even while Hearth is offline. Check existing results before repeating a run.
