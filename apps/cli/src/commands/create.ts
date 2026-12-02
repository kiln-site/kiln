import { randomUUID } from "node:crypto"

import {
  CliGitHubRepository,
  CliSourceId,
  isInstanceId,
  MAXIMUM_APP_FILE_LENGTH,
} from "@workspace/contracts"
import { Effect, Option, Schema } from "effect"
import { Command, Flag } from "effect/cli"

import { asking, Hearth, longRequest, RequestTimeout } from "../api.js"
import { usageError } from "../errors.js"
import { readText, variableFlag } from "../inputs.js"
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

// What only a repository source takes, by the flag that sets it.
const repositoryFlags = ["source", "branch", "path", "no-auto-deploy"] as const

/** `kiln apps create <relay-id> <brick> --name <name> [...]`. */
export const createApp = Command.make(
  "create",
  {
    relayId,
    brick: brickArgument(),
    name: instanceName,
    variable: variableFlag,
    repo: Flag.String("repo").pipe(
      Flag.withDescription(
        "Deploy the Brick's file from a GitHub repository, owner/name"
      ),
      Flag.filter(
        isRepository,
        () => "a repository as owner/name, such as kiln-site/kiln"
      ),
      Flag.optional
    ),
    source: Flag.String("source").pipe(
      Flag.withDescription(
        "With --repo, the GitHub source to read it through; your one usable source when left out"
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
    noAutoDeploy: Flag.Boolean("no-auto-deploy").pipe(
      Flag.withDescription("With --repo, don't deploy each push to the branch"),
      Flag.withoutNegation,
      Flag.withDefault(false)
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
      const repositoryOnly = repositoryFlags.filter((flag) =>
        flag === "no-auto-deploy"
          ? input.noAutoDeploy
          : Option.isSome(input[flag])
      )
      if (Option.isNone(input.repo) && repositoryOnly.length > 0) {
        return yield* usageError(
          `${repositoryOnly.map((flag) => `--${flag}`).join(", ")} ${repositoryOnly.length === 1 ? "needs" : "need"} --repo.`
        )
      }
      if (Option.isSome(input.database) && Option.isSome(input.newDatabase)) {
        return yield* usageError("Pass --database or --new-database, not both.")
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
      const { api } = yield* Hearth
      const created = yield* api.apps
        .create({
          payload: {
            relayId: input.relayId,
            brick: input.brick,
            name: input.name,
            ...(Object.keys(input.variable).length > 0
              ? { variables: input.variable }
              : {}),
            ...(database ? { database } : {}),
            ...(source ? { source } : {}),
            // Made once for this command: a request sent again reserves
            // the same ID and is refused, rather than making a second App.
            idempotencyKey: randomUUID(),
          },
        })
        .pipe(Effect.provideService(RequestTimeout, longRequest))
      // Made either way: what didn't happen after is a warning.
      return answer(
        created,
        (app) =>
          lines([
            `Created ${app.name} (${app.id}).`,
            ...(app.databaseId
              ? [`Connected to database ${app.databaseId}.`]
              : []),
          ]),
        undefined,
        (app) =>
          lines(
            [app.sourceError, app.deployError]
              .filter((error) => error !== null)
              .map((error) => `Warning: ${error}`)
          )
      )
    })
  )
).pipe(
  Command.withShortDescription("Create an App on a Relay from a Brick"),
  Command.withDescription(
    "Create an App on a Relay from a Brick. The Brick decides what it runs, and --variable sets its inputs: `kiln bricks list --kind app` shows each Brick's. A Brick that builds a file takes it from a repository with --repo, or from a local file with --file. Its first deployment is asked for once it is made."
  ),
  Command.withExamples([
    {
      command:
        "kiln apps create <relay-id> docker-image --name web --variable image=nginx:alpine --variable port=json:80",
      description: "An image from a registry",
    },
    {
      command:
        "kiln apps create <relay-id> compose --name stack --file ./compose.yml",
      description: "A local Compose file",
    },
    {
      command:
        "kiln apps create <relay-id> dockerfile --name api --repo owner/api --branch main",
      description: "A Dockerfile from a GitHub repository",
    },
    {
      command:
        "kiln apps create <relay-id> docker-image --name app --variable image=ghcr.io/owner/app --new-database postgres",
      description: "With a new database, named after it",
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
    variable: variableFlag,
    databaseName: textFlag(
      "database-name",
      "The database to make in it; generated when left out"
    ),
    username: textFlag("username", "Its user; generated when left out"),
  },
  asking((input) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const created = yield* api.databases
        .create({
          payload: {
            relayId: input.relayId,
            brick: input.brick,
            name: input.name,
            ...(Object.keys(input.variable).length > 0
              ? { variables: input.variable }
              : {}),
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
      return answer(created, (database) =>
        line(`Created ${database.name} (${database.id}).`)
      )
    })
  )
).pipe(
  Command.withShortDescription("Create a database on a Relay from a Brick"),
  Command.withDescription(
    "Create a database on a Relay from one of Kiln's database Bricks, such as postgres; `kiln bricks list --kind database` shows them and their versions. Its database and user are generated unless named."
  )
)
