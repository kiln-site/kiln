# Start a game server

Run a Minecraft world with the Paper Brick.

## Create the world

In **Infrastructure → Instances**, select **+ → Game Server → Paper**. Name it `survival`, pick a Relay and choose **Provision**.

The server starts out stopped. In **Startup**, check the Minecraft and Java versions, then choose **Apply & Start**. If you only see **Apply**, ask someone with start permission to start it.

```walkthrough
game
```

The [CLI](/cli) starts it by default. Add `--no-start` to review settings first. Replace `<relay-id>` with the full ID from `kiln relays list`.

```sh
kiln servers create '<relay-id>' paper --name survival --alias survival \
  --memory 4GiB --disk 25GiB
kiln server wait '<server-id>'
```

## Join

Wait for the ready message in **Console**. Copy the join address from **Network** into Minecraft. If a friend can't connect, check the [public port and protocol](/ports).

## Change startup

Back up the world before changing versions. Open **Startup** for Brick inputs and Java. Change memory, CPU and disk under **Info**. Limits apply on restart.

```sh
kiln server startup '<server-id>' --memory 6GiB --cpu 2
kiln server info '<server-id>'
```

Switching [Bricks](/bricks) resets inputs to the new recipe's defaults plus your overrides.

## Other games

Choose another [Brick](/bricks) and review its **Startup** inputs before starting. For Factorio, match **Factorio version** to your players’ version and enter **Save name** without `.zip`.
