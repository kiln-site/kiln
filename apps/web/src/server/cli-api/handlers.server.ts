import { CliApi } from "@workspace/contracts"
import { Effect, Layer } from "effect"
import { HttpApiBuilder } from "effect/http-api"

import { cliPrincipal } from "./middleware.server"

// Each endpoint adapts the read or operation Hearth's pages use for the
// caller it authenticated: no permission check, Relay request or lane of
// its own (docs/cli-api.md).

const account = HttpApiBuilder.group(CliApi, "account", (handlers) =>
  handlers.handle("whoami", () =>
    Effect.map(cliPrincipal, ({ credentialId, mode, user }) => ({
      credential: { id: credentialId, mode },
      user: { email: user.email, id: user.id, name: user.name },
    }))
  )
)

/** Every endpoint's handler. */
export const CliApiHandlersLive = Layer.mergeAll(account)
