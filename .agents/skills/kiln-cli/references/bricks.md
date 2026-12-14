## Find a Brick

Every game server, App and database is made from a Brick. List the ones the
account can create from, with the variables each takes:

```sh
kiln bricks list
kiln bricks list --kind app
kiln bricks list --kind database --json
```

Each Brick shows its ID (what a create command takes), its name and kind,
and a row per input: its key (what `--variable` names), label, type,
whether it is required, a select's options, and its default. Inputs Hearth
generates, such as passwords, aren't listed, and a sensitive default is
hidden. Where several catalogs give one ID, its source is shown too. `--json` prints Hearth's answer as it is.

An App whose Brick builds a file can deploy it from a GitHub repository,
read through one of the account's GitHub sources:

```sh
kiln sources list
kiln sources repos [<source-id>]
```

`sources list` shows each source's account, whether it can read
repositories now, and its ID; `sources repos` lists what one can deploy
(its first thousand), with each repository's default branch. Without a
source ID it reads through your one usable source, as `apps create --repo`
does; with several it lists each with the command to run (exit 2,
`invalid_arguments`), and with none it says so (exit 1, `not_found`).
Another person's source is never picked for you, only named. A source
deploys only a repository its GitHub App is installed on: any other is
refused, public or not, before an App is made. GitHub is connected in Hearth, not from
the CLI.
