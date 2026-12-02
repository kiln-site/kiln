import { relayConsoleCommandResultSchema } from "@workspace/contracts"
import { Effect } from "effect"

import { promiseEffect } from "@/effect/promise"
import { requireRelayPermissionEffect } from "@/lib/access-control"
import type { Asker } from "@/operations/operation"
import { instanceRelay, relayFetch } from "@/server/relay-snapshots.server"

/**
 * Sends one line to a game server's console, from its page or the CLI, as
 * whoever asked (`Asker`), so the Relay's audit names the CLI when it was
 * the CLI. It isn't an operation: console input is ordered by the Relay, in
 * the game server's lifecycle lane, like keystrokes in a terminal.
 */
export const sendConsoleCommand = Effect.fn("Servers.console.write")(function* (
  asker: Asker,
  server: { readonly id: string; readonly relayId: string },
  command: string
) {
  yield* requireRelayPermissionEffect({
    user: asker.person,
    relayId: server.relayId,
    permission: "instance.console.write",
    instanceId: server.id,
  })
  return yield* promiseEffect(async () => {
    const response = await relayFetch(
      await instanceRelay(server.relayId),
      `/v1/instances/${encodeURIComponent(server.id)}/console`,
      {
        body: JSON.stringify({ command }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      },
      undefined,
      asker.subject
    )
    return relayConsoleCommandResultSchema.parse(await response.json())
  })
})
