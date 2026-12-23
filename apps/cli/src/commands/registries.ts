import { isInstanceId } from "@workspace/contracts"
import { Effect, Option, Stdio } from "effect"
import { Argument, Command, Flag } from "effect/cli"

import { asking, Hearth } from "../api.js"
import { usageError } from "../errors.js"
import { Json } from "../globals.js"
import { isRegistryLoginId, readStdin } from "../inputs.js"
import { answer, line, lines, tableOr } from "../output.js"
import { promptPasswordEffect } from "../password.js"

// Saved logins for private registries, `kiln registries list|add|update|
// remove`. An App is given one by ID, with --registry-login on `kiln apps
// create` and `kiln app config`. A password is sent once and never shown.

const loginId = Argument.String("login-id").pipe(
  Argument.withDescription(
    "The login's ID, as `kiln registries list` shows it"
  ),
  Argument.filter(
    isRegistryLoginId,
    () => "a login's ID. Run `kiln registries list` to find it"
  )
)

const nameFlag = Flag.String("name").pipe(
  Flag.withDescription("What to call it; its username when left out"),
  Flag.map((value) => value.trim()),
  Flag.optional
)

const relayFlags = {
  relay: Flag.String("relay").pipe(
    Flag.withDescription(
      "A Relay whose Apps may use it, by its ID; repeat it for several"
    ),
    Flag.filter(
      (value: string) => isInstanceId(value),
      () => "a Relay's full 12-character ID. Run `kiln relays list` to find it"
    ),
    Flag.atLeast(0)
  ),
  allRelays: Flag.Boolean("all-relays").pipe(
    Flag.withDescription(
      "Every Relay's Apps may use it, those added later too; administrators only"
    ),
    Flag.withoutNegation,
    Flag.withDefault(false)
  ),
}

// Which Relays the flags name, or nothing when they name none.
const relaysOf = (input: {
  readonly relay: ReadonlyArray<string>
  readonly allRelays: boolean
}) =>
  input.allRelays && input.relay.length > 0
    ? Effect.fail(usageError("Pass --relay or --all-relays, not both."))
    : Effect.succeed(
        input.allRelays
          ? ("all" as const)
          : input.relay.length > 0
            ? input.relay
            : null
      )

const passwordStdin = Flag.Boolean("password-stdin").pipe(
  Flag.withDescription("Read the password or token from standard input"),
  Flag.withoutNegation,
  Flag.withDefault(false)
)

// As long as any registry's, a service account's JSON key among them.
const PASSWORD_INPUT_BYTES = 65_536

/**
 * The registry's password or token: asked for without echo, or read from
 * standard input. No error about it carries it.
 */
const registryPassword = Effect.fn("cli.registries.password")(function* (
  fromStdin: boolean
) {
  const terminal = yield* (yield* Stdio.Stdio).stdinIsTerminal
  if (fromStdin && terminal) {
    return yield* usageError(
      "--password-stdin reads a piped password. Leave it out to be asked for it without echo."
    )
  }
  // A prompt would break the one JSON document stderr may hold.
  if (!fromStdin && (!terminal || (yield* Json))) {
    return yield* usageError(
      "Pipe the registry's password or token with --password-stdin."
    )
  }
  const password = fromStdin
    ? (yield* readStdin(
        PASSWORD_INPUT_BYTES,
        "The password on standard input is longer than Hearth accepts."
      )).replace(/\r?\n$/u, "")
    : yield* promptPasswordEffect("Registry password or token: ")
  if (password === "") return yield* usageError("No password was given.")
  return password
})

const detached = (apps: number) =>
  apps === 0
    ? []
    : [
        `${apps} ${apps === 1 ? "App" : "Apps"} stopped using it, and can't pull private images until you give ${apps === 1 ? "it" : "them"} another: kiln app config <id> --registry-login <login-id>`,
      ]

const list = Command.make(
  "list",
  {},
  asking(() =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const found = yield* api.registries.list()
      return answer(found, ({ logins }) =>
        tableOr(
          "No registry logins are saved.",
          ["NAME", "REGISTRY", "USERNAME", "RELAYS", "APPS", "ID"],
          logins.map((login) => [
            login.name,
            login.registry,
            login.username,
            login.relays === "all" ? "all" : login.relays.join(", "),
            String(login.apps),
            login.id,
          ])
        )
      )
    })
  )
).pipe(
  Command.withDescription(
    "List the saved registry logins you can use, never their passwords"
  )
)

const add = Command.make(
  "add",
  {
    registry: Argument.String("registry").pipe(
      Argument.withDescription(
        "The registry's host, such as ghcr.io, or docker.io for Docker Hub"
      )
    ),
    username: Flag.String("username").pipe(
      Flag.withDescription("The username to log in with")
    ),
    name: nameFlag,
    ...relayFlags,
    passwordStdin,
  },
  asking((input) =>
    Effect.gen(function* () {
      const relays = yield* relaysOf(input)
      if (relays === null) {
        return yield* usageError(
          "Say whose Apps may use it with --relay <relay-id>, or --all-relays."
        )
      }
      const password = yield* registryPassword(input.passwordStdin)
      const { api } = yield* Hearth
      const saved = yield* api.registries.add({
        payload: {
          registry: input.registry,
          username: input.username,
          password,
          relays,
          ...Option.match(input.name, {
            onNone: () => ({}),
            onSome: (name) => ({ name }),
          }),
        },
      })
      return answer(saved, ({ id }) =>
        lines([
          `Saved (${id}).`,
          `Give it to an App: kiln app config <id> --registry-login ${id}`,
        ])
      )
    })
  )
).pipe(
  Command.withShortDescription("Save a login for a private registry"),
  Command.withDescription(
    "Save a login for a private registry, encrypted, for the Apps of the Relays you name. Use a token that can only pull images: whoever controls an App that uses it could read it. It is asked for without echo, or piped with --password-stdin. Hearth doesn't try it until an App pulls with it."
  ),
  Command.withExamples([
    {
      command:
        "kiln registries add ghcr.io --username octocat --relay <relay-id>",
      description: "GitHub's registry; asks for the token",
    },
    {
      command:
        "kiln registries add docker.io --username acme --name 'Docker Hub' --all-relays --password-stdin < token.txt",
      description: "Docker Hub, on every Relay, with a piped token",
    },
  ])
)

const update = Command.make(
  "update",
  {
    id: loginId,
    name: nameFlag.pipe(Flag.withDescription("Rename it")),
    username: Flag.String("username").pipe(
      Flag.withDescription("Log in as this username, with a new password"),
      Flag.optional
    ),
    ...relayFlags,
    newPassword: Flag.Boolean("new-password").pipe(
      Flag.withDescription("Ask for a new password or token"),
      Flag.withoutNegation,
      Flag.withDefault(false)
    ),
    passwordStdin,
  },
  asking((input) =>
    Effect.gen(function* () {
      const relays = yield* relaysOf(input)
      const replacing =
        input.newPassword ||
        input.passwordStdin ||
        Option.isSome(input.username)
      if (relays === null && Option.isNone(input.name) && !replacing) {
        return yield* usageError(
          "Say what to change: --name, --username, --new-password, --password-stdin, --relay or --all-relays."
        )
      }
      const payload = {
        ...(relays === null ? {} : { relays }),
        ...Option.match(input.name, {
          onNone: () => ({}),
          onSome: (name) => ({ name }),
        }),
        ...Option.match(input.username, {
          onNone: () => ({}),
          onSome: (username) => ({ username }),
        }),
        ...(replacing
          ? { password: yield* registryPassword(input.passwordStdin) }
          : {}),
      }
      const { api } = yield* Hearth
      const changed = yield* api.registries.update({
        params: { id: input.id },
        payload,
      })
      return answer(changed, ({ detachedApps }) =>
        lines(["Saved.", ...detached(detachedApps)])
      )
    })
  )
).pipe(
  Command.withShortDescription("Change a saved registry login"),
  Command.withDescription(
    "Change a saved login, such as its token before it expires. What you leave out stays. --relay replaces the Relays it was for, and Apps on any other stop using it. Apps use the change when they next deploy."
  ),
  Command.withExamples([
    {
      command: "kiln registries update <login-id> --password-stdin < token.txt",
      description: "Replace its token",
    },
  ])
)

const remove = Command.make(
  "remove",
  { id: loginId },
  asking(({ id }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const removed = yield* api.registries.remove({ params: { id } })
      return answer(removed, ({ detachedApps }) =>
        detachedApps === 0
          ? line("Deleted.")
          : lines(["Deleted.", ...detached(detachedApps)])
      )
    })
  )
).pipe(
  Command.withShortDescription("Delete a saved registry login"),
  Command.withDescription(
    "Delete a saved login. Apps that use it keep running, but can't pull private images until they are given another."
  )
)

/** `kiln registries list|add|update|remove`. */
export const registries = Command.make("registries").pipe(
  Command.withDescription("Saved logins for private image registries"),
  Command.withSubcommands([list, add, update, remove])
)
