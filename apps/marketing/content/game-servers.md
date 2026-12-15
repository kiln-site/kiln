# Start a game server

Run a Minecraft world with the Paper Brick.

## Create the world

Open **Infrastructure → Game Servers → Add Game Server**. Pick a Relay with room for the world. Choose **Paper**, name it `survival` and review the Minecraft and Java versions.

```walkthrough
game
```

Or use the [CLI](/cli). Replace `<relay-id>` with the full ID from `kiln relays list`.

```sh
kiln servers create '<relay-id>' paper --name survival --alias survival \
  --memory 4GiB --disk 25GiB
kiln server wait '<server-id>'
```

## Join

Wait for the ready message in **Console**. Copy the join address from **Network** into Minecraft. If a friend can't connect, check the [public port and protocol](/ports).

## Change startup

Back up the world before changing versions. Open **Startup** for Brick inputs, Java, memory and CPU. A change can restart the game.

```sh
kiln server startup '<server-id>' --memory 6GiB --cpu 2
kiln server info '<server-id>'
```

Switching [Bricks](/bricks) resets inputs to the new recipe's defaults plus your overrides. Use `--no-start` to leave the game stopped.
