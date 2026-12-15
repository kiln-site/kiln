# Bricks

A Brick is an installation recipe with inputs, defaults and versions.

## Official catalog

| Kind | Bricks |
| --- | --- |
| Minecraft | Paper, Folia, Forge, Fabric, Velocity |
| Other game servers | Palworld, Rust, Valheim, ARK: Survival Evolved, Terraria, Hytale, Factorio, Satisfactory, Core Keeper |
| Apps | Docker image, Dockerfile, Docker Compose, Umami, WordPress, Beszel, Beszel Agent |
| Monitoring | [Observability](/observability), Grafana, Loki, Tempo, Prometheus, OpenTelemetry Collector |
| Databases | PostgreSQL, MySQL, MariaDB, Redis, Valkey |
| Tunnels | [Tailscale](/tunnels) |

## Pick a recipe

In Hearth, choose **Instances → + → App** for Umami, WordPress or Observability. Each creates a group of instances. Add Tailscale under **Infrastructure → Tunnels**.

The CLI lists recipes for individual game servers, Apps and databases only.

```sh
kiln bricks list --kind server
kiln bricks list --kind app
kiln bricks list --kind database
```

Use the exact Brick ID and declared inputs. For example, the Dockerfile App Brick accepts `--variable port=3000`. On a game server, explicit `--game-version` and `--java-version` flags override matching variables.

## Use a custom Brick

In the Brick picker, open **Catalogs** to add a catalog or **Custom Brick** to save a recipe from an HTTPS URL. Review its source, image, startup commands, file access and network access first.

For a new recipe, start with the [Brick format](https://github.com/kiln-site/kiln/blob/main/apps/bricks/docs/brick-v2.md) and compare a [built-in Brick](https://github.com/kiln-site/kiln/tree/main/apps/bricks). Test on a disposable instance.

## Update a recipe

Inspect **Info → Updates** for followed Brick changes. Compare inputs and back up persistent files before choosing **Update Brick**. For one repository's deploy settings, use a [Kiln file](/kiln-file).
