import { createHash, randomUUID } from "node:crypto"

import { cliAccessTokenPrefix, type CliAccessMode } from "@workspace/contracts"
import { Effect } from "effect"

import { handleCliApiRequest } from "@/server/cli-api/serve.server"

import { insertRows } from "./seed"

// A CLI credential for `userId`, as linking a CLI stores one, and the token
// that authenticates as it.
export const insertCliCredential = (
  userId: string,
  options: {
    readonly mode?: CliAccessMode
    readonly revokedAt?: number
  } = {}
) =>
  Effect.gen(function* () {
    const token = `${cliAccessTokenPrefix}${randomUUID()}`
    const id = randomUUID()
    yield* insertRows("cli_credential", {
      id,
      user_id: userId,
      name: "Test CLI",
      token_hash: createHash("sha256").update(token).digest("hex"),
      access_mode: options.mode ?? "full_access",
      revoked_at: options.revokedAt ?? null,
      created_at: Date.UTC(2026, 0, 1),
    })
    return { id, token }
  })

// Asks the CLI API as the CLI does, through Hearth's real route, and reads
// its answer.
export const askCliApi = (
  path: string,
  options: {
    readonly token?: string
    readonly method?: string
    // Sent as JSON.
    readonly body?: unknown
    // Sent as they are, as a stream the CLI uploads is.
    readonly bytes?: string | Blob
  } = {}
) =>
  Effect.promise(async () => {
    const response = await handleCliApiRequest(
      new Request(`https://hearth.test/api/cli/v2${path}`, {
        method: options.method ?? "GET",
        headers: {
          ...(options.token
            ? { authorization: `Bearer ${options.token}` }
            : {}),
          ...(typeof options.bytes === "string"
            ? { "content-type": "application/octet-stream" }
            : options.body === undefined
              ? {}
              : { "content-type": "application/json" }),
        },
        ...(options.bytes !== undefined
          ? { body: options.bytes }
          : options.body === undefined
            ? {}
            : { body: JSON.stringify(options.body) }),
      })
    )
    const text = await response.text()
    return {
      status: response.status,
      body: (text ? JSON.parse(text) : null) as Record<string, unknown> | null,
      text,
    }
  })
