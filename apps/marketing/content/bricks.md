# Bricks

A Brick is an installation recipe with inputs, defaults and versions.

## Pick a recipe

```sh
kiln bricks list --kind server
kiln bricks list --kind app
kiln bricks list --kind database
```

Use the exact Brick ID and declared inputs. For example, the Dockerfile App Brick accepts `--variable port=3000`. On a game server, explicit `--game-version` and `--java-version` flags override matching variables.

## Use a custom Brick

Review the source, image, startup commands, filesystem needs and network access before adding a community catalog or HTTPS recipe. A custom recipe used during creation can be saved to your account.

For a new recipe, start with the [Brick format](https://github.com/kiln-site/kiln/blob/main/apps/bricks/docs/brick-v2.md) and compare a [built-in Brick](https://github.com/kiln-site/kiln/tree/main/apps/bricks). Test on a disposable instance.

## Update a recipe

Inspect **Info → Updates** for followed Brick changes. Compare inputs and back up persistent files before changing recipes. For one repository's deploy settings, use a [Kiln file](/kiln-file).
