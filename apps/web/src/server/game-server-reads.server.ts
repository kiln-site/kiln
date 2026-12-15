import { relayConsoleSchema } from "@workspace/contracts"
import { Effect, Schema } from "effect"

import { RelayUnavailableError } from "@/effect/errors"
import { promiseEffect } from "@/effect/promise"
import { requireRelayPermissionEffect } from "@/lib/access-control"
import { relayConnectionSnapshot, relayRpc } from "@/lib/relay-connection"
import { activeRelay } from "@/lib/relay-registry"
import type { Asker } from "@/operations/operation"
import { refuseFailedCreation } from "@/server/failed-creation.server"

// What only a game server has to read: its console's history and how to
// reach its files over SFTP. Each asks as whoever asked (`Asker`), so the
// Relay's audit names the CLI when it was the CLI.

/** SFTP can't reach this game server now, and why, for whoever asked. */
export class SftpUnavailableError extends Schema.TaggedError<SftpUnavailableError>()(
  "SftpUnavailableError",
  { message: Schema.String }
) {}

/** The latest lines of a game server's console, up to `limit`. */
export const readConsoleHistory = Effect.fn("Servers.console.history")(
  function* (
    asker: Asker,
    server: { readonly id: string; readonly relayId: string },
    limit: number
  ) {
    yield* requireRelayPermissionEffect({
      user: asker.person,
      relayId: server.relayId,
      permission: "instance.console.read",
      instanceId: server.id,
    })
    const history = yield* promiseEffect(async () =>
      relayConsoleSchema.parse(
        await relayRpc(
          await activeRelay(server.relayId),
          "instance.console.history",
          { instanceId: server.id, limit },
          undefined,
          asker.subject
        )
      )
    )
    // The Relay reads at least its own minimum; whoever asked for fewer
    // gets the latest of them.
    return history.lines.length > limit
      ? { ...history, lines: history.lines.slice(-limit), truncated: true }
      : history
  }
)

/**
 * Where a game server's files are served over SFTP, from what its Relay last
 * pushed Hearth: its address, the host key to expect, and the folder that is
 * the server's. The person signs in as their email address.
 */
export const readSftpConnection = Effect.fn("Servers.sftp")(function* (
  asker: Asker,
  server: { readonly id: string; readonly relayId: string }
) {
  yield* requireRelayPermissionEffect({
    user: asker.person,
    relayId: server.relayId,
    permission: "instance.sftp.connect",
    instanceId: server.id,
  })
  const snapshot = relayConnectionSnapshot(server.relayId)
  if (!snapshot) {
    return yield* new RelayUnavailableError({
      message: "Hearth isn't connected to this server's Relay right now.",
      retryable: true,
    })
  }
  yield* refuseFailedCreation({ ...server, kind: "server" })
  const sftp = snapshot.relay?.sftp
  if (!sftp || !snapshot.instances.some(({ id }) => id === server.id)) {
    return yield* new SftpUnavailableError({
      message: "SFTP is not configured for this server's Relay.",
    })
  }
  if (sftp.publication === "not_published") {
    return yield* new SftpUnavailableError({
      message: `Relay SFTP port ${sftp.port}/tcp is not published by Docker. Publish the port and retry.`,
    })
  }
  return {
    host: sftp.host,
    port: sftp.port,
    hostKeyFingerprint: sftp.hostKeyFingerprint,
    username: asker.person.email,
    root: `/${server.id}`,
  }
})
