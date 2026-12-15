# Console and logs

Send game commands and find the response in a busy log.

## Check players

In the game's **Console**, wait for startup to finish. Enter `list` on Paper. Search for the reply and compare the player count with your game.

```sh
kiln console '<server-id>' "list" --wait
```

The console sends game commands. **Terminal** opens a shell inside the container. Use **Logs** to inspect output without sending anything.

## Find an error

```sh
kiln logs '<server-id>' --limit 200 --timestamps
kiln logs '<server-id>' --since 10m --grep ERROR
```

`--grep` is case-sensitive. Use `--follow` for live output. After a disconnect, check history for a gap. A missing reply can mean the command ran before the wait timed out.

## Share a log

Open the log in **Files**. Check for tokens, chat, addresses and player information before sharing to mclo.gs. Send only the part needed to reproduce the problem.
