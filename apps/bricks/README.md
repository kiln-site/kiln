# Kiln Bricks

Bricks are versioned, declarative recipes that tell Kiln how to run
something. This Kiln monorepo app contains the official catalog, reusable
Ember container runtimes, and the public specification.

```text
index.yml            generated catalog for version-aware readers
current.yml          generated catalog for older readers
current/             recipes with no minimum Kiln version
versions/<revision>/ recipes that require a particular Kiln build or later
embers/              reusable OCI runtimes
schema/              machine-readable format schemas
docs/                format and authoring documentation
bricks.yml           the frozen v2 catalog for releases before metadata.keywords
bricks/              its frozen recipes and Compose files
catalog.yml          the kiln.brick/v1 catalog, kept for Relays not yet updated
recipes/             its kiln.brick/v1 recipes
```

A Brick is intentionally data, not Kiln code. It selects any OCI image,
declares an install form, maps the answers into the environment, and
describes ports and readiness. A Relay that understands the Brick's `format`
can run a new one without being updated.

`catalog.yml`, `recipes/`, `bricks.yml` and `bricks/` are frozen. Relays that haven't updated yet read
them from this repository's `main` branch, so they stay until those Relays
are gone. See the [contribution guide](CONTRIBUTING.md) before adding a recipe.

## Validate locally

```bash
pnpm --filter @kiln-site/bricks test
```

The official catalog is published directly from
`apps/bricks/index.yml` on this repository's `main` branch. Hearth checks
again on the next read after five minutes. A recipe-only change runs CI
without publishing Kiln images or a CLI release. If the preceding Kiln
release failed, start a fresh Nightly release from `main` to retry it.

## Official Ember images

The official catalog uses prebuilt images published from this repository:

```text
ghcr.io/kiln-site/bricks-java:11
ghcr.io/kiln-site/bricks-java:17
ghcr.io/kiln-site/bricks-java:21
ghcr.io/kiln-site/bricks-java:25
ghcr.io/kiln-site/bricks-steamcmd:latest
```

Bricks may use these images or any other OCI image. Prebuilt official Embers
keep deployments small and repeatable while leaving custom Bricks independent.

## Game server setup

The game servers below follow the [Pterodactyl game eggs](https://github.com/pterodactyl/game-eggs/tree/e9a5c5d79331ffc3477855c121d2b2ee5db4d10f)
for install sources, launch options and readiness. Rust and Satisfactory use
Kiln's SteamCMD image. The others use public [Pterodactyl images](https://github.com/pterodactyl/yolks)
with the install and start commands in each Brick. Run these on an amd64
Relay. Factorio also supports arm64 with native builds from 2.1 onward.

A fixed port needs to be free on the Relay. Kiln allocates the other ports
and shows them on the game server. All five SteamCMD games check for updates
on startup.

| Game                  | Relay ports                        | First start                                                                                                                                                     |
| --------------------- | ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ARK: Survival Evolved | UDP 7779, 7780, 27015              | Allow time for the map to load. The game and raw ports start at 7779 to leave 7777 for Satisfactory. RCON stays inside the container.                           |
| Core Keeper           | Two allocated UDP ports            | Share the game ID from `GameID.txt` with players.                                                                                                               |
| Factorio              | Allocated UDP port                 | Join by address. The game is unlisted and loads the named save from `saves/`.                                                                                   |
| Hytale                | Allocated UDP port                 | Follow the downloader link in the console, then run `/auth login device` and `/auth persistence Encrypted` after boot. Keep the downloader credentials private. |
| Rust                  | UDP 28015, 27017 and TCP 28082     | The query and Rust+ ports are published. RCON is not published.                                                                                                 |
| Satisfactory          | TCP and UDP 7777, TCP 8888         | Claim the game server in Server Manager and set an admin password before sharing its address.                                                                   |
| Terraria              | One allocated port for TCP and UDP | A missing world is created in `worlds/`. Size and difficulty only affect new worlds.                                                                            |
| Valheim               | UDP 2456, 2457                     | Choose a join password of 5 to 20 characters and share it with players.                                                                                         |

See [the specification](docs/brick-v2.md) and the
[contribution guide](CONTRIBUTING.md).
