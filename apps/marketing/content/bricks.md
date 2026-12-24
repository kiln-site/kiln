# Bricks

A Brick is an installation recipe with inputs, defaults and versions.

## Official catalog

| Kind               | Bricks                                                                                                |
| ------------------ | ----------------------------------------------------------------------------------------------------- |
| Minecraft          | Paper, Folia, Forge, Fabric, Velocity                                                                 |
| Other game servers | Palworld, Rust, Valheim, ARK: Survival Evolved, Terraria, Hytale, Factorio, Satisfactory, Core Keeper |
| Apps               | Docker image, Dockerfile, Docker Compose, Umami, WordPress, Beszel, Beszel Agent                      |
| Monitoring         | [Observability](/observability), Grafana, Loki, Tempo, Prometheus, OpenTelemetry Collector            |
| Databases          | PostgreSQL, MySQL, MariaDB, Redis, Valkey                                                             |
| Tunnels            | [Tailscale](/tunnels)                                                                                 |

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

## Set default tags

Use `metadata.keywords` for search terms like `minecraft` or `java`. Older Bricks’ `metadata.tags` still work as keywords.

Put `tags: [production]` at the top level to tag a new instance. On a group Brick this applies to every member. Add `tags: [nightly]` under a member to give it both tags. A referenced Brick also contributes its defaults.

Kiln applies default [tags](/tags) when a platform administrator installs a Brick. Other installers see a warning and get the instances without default tags. Check the names before installing. A tag can put an instance on an existing schedule immediately. Brick updates leave membership unchanged.

## Update a recipe

Inspect **Info → Updates** for followed Brick changes. Compare inputs and back up persistent files before choosing **Update Brick**. For one repository's deploy settings, use a [Kiln file](/kiln-file).

Some Apps have limits you can change after installing, such as how long Prometheus keeps metrics. Choose **Configure** on the App's **Info** page, edit the values, then **Save and redeploy**. The App keeps following its Brick, and updates keep your values. Lowering a retention or storage limit permanently deletes the data past it.
