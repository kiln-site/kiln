import { randomUUID } from "node:crypto"

import {
  type CliCreatedApp,
  CliGitHubRepository,
  CliSourceId,
  isInstanceId,
  MAXIMUM_APP_FILE_LENGTH,
} from "@workspace/contracts"
import { Effect, Option, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"

import { asking, Hearth, longRequest, RequestTimeout } from "../api.js"
import { usageError } from "../errors.js"
import {
  bindFlag,
  sharedVariableFlag,
  kilnDatabaseFlag,
  readText,
  registryLoginFlag,
  variableFileFlag,
  variableFlag,
  variablesOf,
} from "../inputs.js"
import { answer, line, lines } from "../output.js"
import { brickArgument, brickFlag, instanceName, relayId } from "../params.js"

// Creating an App or a database, as `kiln servers create` creates a game
// server. The Brick decides what it runs; the CLI passes its variables on
// and knows none of them.

// The most bytes a file sent with --file can take and still fit: UTF-8
// spends at most three bytes on each UTF-16 unit a string's length counts.
// A larger one isn't read further, and one read is measured in characters
// as the request is, each refused with a word about --repo.
const MAXIMUM_FILE_BYTES = MAXIMUM_APP_FILE_LENGTH * 3
const fileTooLarge = `A file sent with --file is at most ${MAXIMUM_APP_FILE_LENGTH.toLocaleString("en-US")} characters. Deploy a larger one from a repository with --repo.`

// Trimmed, and otherwise left to the CLI API's request, which refuses a
// value it doesn't take as a usage error before anything is sent. The flags
// here check only what deserves a message of its own.
const textFlag = (name: string, description: string) =>
  Flag.String(name).pipe(
    Flag.withDescription(description),
    Flag.map((value) => value.trim()),
    Flag.optional
  )

const isRepository = Schema.is(CliGitHubRepository)
const isSourceId = Schema.is(CliSourceId)

// An App that was made, whatever it was made from, and what was made or
// connected with it, each by the ID that finds it again.
const created = (
  app: typeof CliCreatedApp.Type,
  input: {
    noDeploy: boolean
    noAutoDeploy: boolean
    repo: Option.Option<string>
  }
) =>
  answer(
    app,
    (made) =>
      lines([
        `Created ${made.name} (${made.id}).`,
        ...made.databases.map(
          ({ id, key, made: isNew }) =>
            `${isNew ? "Created" : "Connected to"} database ${id}${key === null ? "" : ` for ${key}`}.`
        ),
        ...made.volumes.map(
          ({ id, name }) => `Created volume ${name} (${id}).`
        ),
        ...(made.groupId === null ? [] : [`Put it in group ${made.groupId}.`]),
        ...made.routes.map(
          ({ hostname, path }) => `Routed ${hostname}${path ?? ""}.`
        ),
        ...(input.noDeploy && made.sourceError === null
          ? [
              `Run \`kiln deploy ${made.id}\` when ready.`,
              ...(Option.isSome(input.repo) && !input.noAutoDeploy
                ? ["Deploy on push is still enabled."]
                : []),
            ]
          : []),
      ]),
    undefined,
    // Made either way: what didn't happen after is a warning.
    (made) =>
      lines(
        [
          made.aliasWarning ?? null,
          made.tagWarning ?? null,
          made.sourceError,
          made.routeError,
          made.groupError,
          made.deployError,
        ]
          .filter((error) => error !== null)
          .map((error) => `Warning: ${error}`)
      )
  )

/** `kiln apps create <relay-id> [brick] --name <name> [...]`. */
export const createApp = Command.make(
  "create",
  {
    relayId,
    brick: brickArgument(
      "A Brick's ID, as `kiln bricks list` shows it, or its HTTPS address; left out with --kiln-file"
    ).pipe(Argument.optional),
    name: instanceName,
    alias: Flag.String("alias").pipe(
      Flag.withDescription("Instance alias used by variable references"),
      Flag.optional
    ),
    bind: bindFlag,
    sharedVariable: sharedVariableFlag,
    registryLogin: registryLoginFlag,
    variable: variableFlag,
    variableFile: variableFileFlag,
    repo: Flag.String("repo").pipe(
      Flag.withDescription(
        "Deploy the Brick's file from a GitHub repository, owner/name, that a source includes (`kiln sources repos`)"
      ),
      Flag.filter(
        isRepository,
        () => "a repository as owner/name, such as kiln-site/kiln"
      ),
      Flag.optional
    ),
    source: Flag.String("source").pipe(
      Flag.withDescription(
        "With --repo, choose a GitHub source by ID from `kiln sources list`. Required if you have several usable sources"
      ),
      Flag.filter(
        isSourceId,
        () => "a source's ID. Run `kiln sources list` to find it"
      ),
      Flag.optional
    ),
    branch: textFlag(
      "branch",
      "With --repo, the branch to deploy; its default branch when left out"
    ),
    path: textFlag(
      "path",
      "With --repo, where the file is in it; where the Brick says when left out"
    ),
    noDeploy: Flag.Boolean("no-deploy").pipe(
      Flag.withDescription(
        "Skip the first deployment so you can set secrets or seed a database. Later pushes can still deploy the App"
      ),
      Flag.withoutNegation,
      Flag.withDefault(false)
    ),
    noAutoDeploy: Flag.Boolean("no-auto-deploy").pipe(
      Flag.withDescription(
        "With --repo, disable deployments on push. Use --no-deploy to skip the first deployment"
      ),
      Flag.withoutNegation,
      Flag.withDefault(false)
    ),
    kilnFile: Flag.Literals("kiln-file", ["follow", "init"]).pipe(
      Flag.withDescription(
        "With --repo and no Brick, make it from the repository's Kiln file: follow reads the file again at every deployment, init only sets the App up"
      ),
      Flag.optional
    ),
    file: Flag.String("file").pipe(
      Flag.withDescription(
        "A local Compose file or Dockerfile for the Brick to run, or - for standard input"
      ),
      Flag.optional
    ),
    database: Flag.String("database").pipe(
      Flag.withDescription("Connect it to a database on its Relay, by its ID"),
      Flag.filter(
        (value: string) => isInstanceId(value),
        () =>
          "a database's full 12-character ID. Run `kiln databases list` to find it"
      ),
      Flag.optional
    ),
    newDatabase: brickFlag(
      "new-database",
      "Make a database for it from this Brick, named after it"
    ),
    kilnDatabase: kilnDatabaseFlag,
    noGroup: Flag.Boolean("no-group").pipe(
      Flag.withDescription(
        "With --kiln-file, don't put the App and the databases made with it in a group"
      ),
      Flag.withoutNegation,
      Flag.withDefault(false)
    ),
  },
  asking((input) =>
    Effect.gen(function* () {
      // Every combination that can't be meant is refused before the file
      // is read or anything is sent.
      if (Option.isSome(input.repo) && Option.isSome(input.file)) {
        return yield* usageError(
          "Pass --repo or --file, not both: the Brick runs one file."
        )
      }
      if (
        Option.contains(input.file, "-") &&
        Option.contains(input.variableFile, "-")
      ) {
        return yield* usageError(
          "Only one of --file and --variable-file can read standard input."
        )
      }
      // What only a repository source takes, by the flag that sets it.
      const repositoryOnly = [
        ...(Option.isSome(input.source) ? ["--source"] : []),
        ...(Option.isSome(input.branch) ? ["--branch"] : []),
        ...(Option.isSome(input.path) ? ["--path"] : []),
        ...(input.noAutoDeploy ? ["--no-auto-deploy"] : []),
        ...(Option.isSome(input.kilnFile) ? ["--kiln-file"] : []),
      ]
      // What only a Kiln file takes.
      const kilnOnly = [
        ...(Object.keys(input.kilnDatabase).length > 0
          ? ["--kiln-database"]
          : []),
        ...(input.noGroup ? ["--no-group"] : []),
      ]
      if (Option.isNone(input.kilnFile) && kilnOnly.length > 0) {
        return yield* usageError(
          `${kilnOnly.join(", ")} ${kilnOnly.length === 1 ? "needs" : "need"} --kiln-file.`
        )
      }
      if (Option.isNone(input.repo) && repositoryOnly.length > 0) {
        return yield* usageError(
          `${repositoryOnly.join(", ")} ${repositoryOnly.length === 1 ? "needs" : "need"} --repo.`
        )
      }
      if (Option.isSome(input.database) && Option.isSome(input.newDatabase)) {
        return yield* usageError("Pass --database or --new-database, not both.")
      }
      if (Option.isSome(input.kilnFile) && Option.isSome(input.repo)) {
        // The file says what a Brick and these would.
        const unread = [
          ...(Option.isSome(input.brick) ? ["the Brick"] : []),
          ...(Object.keys(input.variable).length > 0 ? ["--variable"] : []),
          ...(Option.isSome(input.variableFile) ? ["--variable-file"] : []),
          ...(Option.isSome(input.path) ? ["--path"] : []),
          ...(Option.isSome(input.database) ? ["--database"] : []),
          ...(Option.isSome(input.newDatabase) ? ["--new-database"] : []),
        ]
        if (unread.length > 0) {
          return yield* usageError(
            `Leave out ${unread.join(", ")} with --kiln-file: the Kiln file says what the App builds and sets.`
          )
        }
        const { api } = yield* Hearth
        return created(
          yield* api.apps
            .createFromKilnFile({
              payload: {
                relayId: input.relayId,
                name: input.name,
                ...(input.bind.length ? { references: input.bind } : {}),
                ...(input.sharedVariable.length
                  ? { sharedVariables: input.sharedVariable }
                  : {}),
                ...(input.registryLogin.length
                  ? { registryLogins: input.registryLogin }
                  : {}),
                ...(Option.isSome(input.alias)
                  ? { alias: input.alias.value }
                  : {}),
                repository: input.repo.value,
                mode: input.kilnFile.value,
                ...(input.noDeploy ? { deploy: false } : {}),
                ...Option.match(input.source, {
                  onNone: () => ({}),
                  onSome: (id) => ({ source: id }),
                }),
                ...Option.match(input.branch, {
                  onNone: () => ({}),
                  onSome: (branch) => ({ branch }),
                }),
                ...(input.noAutoDeploy ? { autoDeploy: false } : {}),
                ...(Object.keys(input.kilnDatabase).length > 0
                  ? { databases: input.kilnDatabase }
                  : {}),
                ...(input.noGroup ? { group: false } : {}),
                // Made once for this command: a request sent again
                // reserves the same ID and is refused, rather than making
                // a second App.
                idempotencyKey: randomUUID(),
              },
            })
            .pipe(Effect.provideService(RequestTimeout, longRequest)),
          input
        )
      }
      if (Option.isNone(input.brick)) {
        return yield* usageError(
          "Name the Brick to create it from, or pass --repo and --kiln-file to make it from a repository's Kiln file."
        )
      }
      const source = Option.isSome(input.repo)
        ? {
            repository: input.repo.value,
            ...Option.match(input.source, {
              onNone: () => ({}),
              onSome: (id) => ({ source: id }),
            }),
            ...Option.match(input.branch, {
              onNone: () => ({}),
              onSome: (branch) => ({ branch }),
            }),
            ...Option.match(input.path, {
              onNone: () => ({}),
              onSome: (path) => ({ path }),
            }),
            ...(input.noAutoDeploy ? { autoDeploy: false } : {}),
          }
        : Option.isSome(input.file)
          ? {
              file: yield* readText(
                input.file.value,
                MAXIMUM_FILE_BYTES,
                fileTooLarge
              ).pipe(
                Effect.filterOrFail(
                  (text) => text.length <= MAXIMUM_APP_FILE_LENGTH,
                  () => usageError(fileTooLarge)
                )
              ),
            }
          : undefined
      const database = Option.isSome(input.database)
        ? { id: input.database.value }
        : Option.isSome(input.newDatabase)
          ? { brick: input.newDatabase.value }
          : undefined
      const variables = yield* variablesOf(input)
      const { api } = yield* Hearth
      return created(
        yield* api.apps
          .create({
            payload: {
              relayId: input.relayId,
              brick: input.brick.value,
              name: input.name,
              ...(input.bind.length ? { references: input.bind } : {}),
              ...(input.sharedVariable.length
                ? { sharedVariables: input.sharedVariable }
                : {}),
              ...(input.registryLogin.length
                ? { registryLogins: input.registryLogin }
                : {}),
              ...(Option.isSome(input.alias)
                ? { alias: input.alias.value }
                : {}),
              ...(input.noDeploy ? { deploy: false } : {}),
              ...(Object.keys(variables).length > 0 ? { variables } : {}),
              ...(database ? { database } : {}),
              ...(source ? { source } : {}),
              // As above: sent again, it is refused, not made twice.
              idempotencyKey: randomUUID(),
            },
          })
          .pipe(Effect.provideService(RequestTimeout, longRequest)),
        input
      )
    })
  )
).pipe(
  Command.withShortDescription("Create an App on a Relay from a Brick"),
  Command.withDescription(
    "Run `kiln skill show apps` for a deployment walkthrough. Choose a Relay with `kiln relays list`, a GitHub source with `kiln sources list` and Brick inputs with `kiln bricks list --kind app`. A Brick that builds a file takes it from a repository with --repo, or from a local file with --file. Only --repo includes the repository build context. A repository with a Kiln file (kiln.yaml) needs no Brick: --repo with --kiln-file makes the App the file describes. Pass --no-deploy to skip the first deployment and run `kiln deploy <app-id>` when ready."
  ),
  Command.withExamples([
    {
      command:
        "kiln apps create <relay-id> docker-image --name web --variable image=nginx:alpine --variable port=80",
      description: "An image from a registry",
    },
    {
      command:
        "kiln apps create <relay-id> docker-image --name web --variable image=ghcr.io/acme/web:1 --registry-login <login-id>",
      description: "A private image, with a login from `kiln registries list`",
    },
    {
      command:
        "kiln apps create <relay-id> compose --name stack --file ./compose.yml",
      description: "A local Compose file",
    },
    {
      command:
        "kiln apps create <relay-id> dockerfile --name api --repo owner/api --source <source-id> --branch main --variable port=3000",
      description:
        "An HTTP App listening on port 3000, built from a GitHub Dockerfile",
    },
    {
      command:
        "kiln apps create <relay-id> docker-image --name app --variable image=ghcr.io/owner/app --new-database postgres",
      description: "With a new database, named after it",
    },
    {
      command:
        "kiln apps create <relay-id> --name site --repo owner/site --kiln-file follow --no-deploy --no-auto-deploy",
      description: "Follow a Kiln file and wait for a manual deployment",
    },
    {
      command:
        "kiln apps create <relay-id> --name site --repo owner/site --kiln-file follow --kiln-database main=<database-id>",
      description:
        "With a database already on the Relay for the one its Kiln file calls main",
    },
  ])
)

/** `kiln databases create <relay-id> <brick> --name <name> [...]`. */
export const createDatabase = Command.make(
  "create",
  {
    relayId,
    brick: brickArgument(
      "One of Kiln's database Bricks, by its ID as `kiln bricks list --kind database` shows it"
    ),
    name: instanceName,
    alias: Flag.String("alias").pipe(
      Flag.withDescription("Instance alias used by variable references"),
      Flag.optional
    ),
    variable: variableFlag,
    variableFile: variableFileFlag,
    databaseName: textFlag(
      "database-name",
      "The database to make in it; generated when left out"
    ),
    username: textFlag("username", "Its user; generated when left out"),
  },
  asking((input) =>
    Effect.gen(function* () {
      const variables = yield* variablesOf(input)
      const { api } = yield* Hearth
      const created = yield* api.databases
        .create({
          payload: {
            relayId: input.relayId,
            brick: input.brick,
            name: input.name,
            ...(Option.isSome(input.alias) ? { alias: input.alias.value } : {}),
            ...(Object.keys(variables).length > 0 ? { variables } : {}),
            ...Option.match(input.databaseName, {
              onNone: () => ({}),
              onSome: (databaseName) => ({ databaseName }),
            }),
            ...Option.match(input.username, {
              onNone: () => ({}),
              onSome: (username) => ({ username }),
            }),
            // As an App's: sent again, it is refused rather than made twice.
            idempotencyKey: randomUUID(),
          },
        })
        .pipe(Effect.provideService(RequestTimeout, longRequest))
      return answer(
        created,
        (database) => line(`Created ${database.name} (${database.id}).`),
        undefined,
        (database) =>
          lines(
            [database.aliasWarning, database.tagWarning].flatMap((message) =>
              message ? ["Warning: " + message] : []
            )
          )
      )
    })
  )
).pipe(
  Command.withShortDescription("Create a database on a Relay from a Brick"),
  Command.withDescription(
    "Create a database on a Relay from one of Kiln's database Bricks, such as postgres; `kiln bricks list --kind database` shows them and their versions. Its database and user are generated unless named."
  )
)
