# Contributing a Brick

1. Copy the closest Brick in `current/`.
2. Give it a globally recognizable lowercase `metadata.id`.
3. Pin or deliberately channel the container image tag. An App or group
   Brick names the version it runs, such as `:3.4.1`, never `latest`: a
   newer version is a new `revision`, which installs are then offered.
4. Expose every per-deployment customization through `inputs`; never bake
   credentials or server-specific values into a Brick.
5. Run `pnpm --filter @kiln-site/bricks catalog` and
   `pnpm --filter @kiln-site/bricks test` from the monorepo root.
   Commit the generated indexes with the recipe. CI checks both.

## Choosing a minimum version

For a Brick using existing features, put `<id>.yml` in `current/` and
omit `metadata.minKilnVersion`. Both catalogs will include it. These
recipes are for the newest Kiln: an installation that is behind updates
before it can read one with a newer field. On the official repository CI
checks changed recipes against the schema of the newest published release,
or the published tag you specify for a versioned recipe.

That holds while Kiln has only nightlies. Once it has a stable release, these
recipes and that check have to follow the newest stable one, or a recipe only
a nightly can read would stop everyone on stable loading the catalog.

For a new field, ship Kiln support first, in a pull request of its own. A
recipe is live once merged, and one that a Kiln can't read stops it loading
the whole catalog. CI passes once a release supports the field.

To keep offering older Kilns the previous revision, set
`metadata.minKilnVersion` to the first build that supports the new one, for
example `"0.1.0-nightly.20261216.034036"`. Use the complete UTC timestamp, including
leading zeroes. Stable promotion reuses the nightly images, so the first
supporting nightly is also the right minimum for those images.

Put the recipe in `versions/<revision>/<id>.yml`, with its carried files
beside it and icons under `../../icons/`. Use `.yaml` for carried YAML
files because `.yml` is reserved for recipes. Raise `metadata.revision` when
publishing a replacement. Keep previously published files in place so an
older installation can still use its newest compatible revision. Give a
group at least the minimum needed by the members it references.

Optional Brick icons belong in `icons/` and are linked from the Brick through
`metadata.icon`; do not paste SVG markup into YAML. See
[`icons/README.md`](icons/README.md) for the artwork rules.

Official Bricks must use images with a public source, retain Relay's default
container hardening, and document unusual architecture or port requirements.
Third-party Bricks do not need to be added here: Hearth can deploy an HTTPS
Brick URL directly.

Changes to the meaning of existing fields require a new format. Kiln rejects
unknown fields so typos cannot silently change a deployment. The format is
defined in `packages/contracts/src/brick-recipe.ts`; after changing it, run
`pnpm vp test run src/brick-recipe.test.ts -u` in `packages/contracts` to
regenerate `schema/brick-v2.schema.json`.

Keep `bricks.yml` and `bricks/` frozen for releases that read `metadata.tags`
for search. Earlier releases still read `catalog.yml` and `recipes/`.
