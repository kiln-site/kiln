import { Schema } from "effect"

import { cliAccessModes } from "../cli.js"

// What the CLI API answers. Each is defined for the CLI: small, stable, and
// safe to show, so a field that isn't here can't leak through it.

export const CliWhoami = Schema.Struct({
  credential: Schema.Struct({
    id: Schema.String,
    mode: Schema.Literals(cliAccessModes),
  }),
  user: Schema.Struct({
    email: Schema.String,
    id: Schema.String,
    name: Schema.String,
  }),
})
export type CliWhoami = typeof CliWhoami.Type
